import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { findIssues, auditIssues } from "../../dist/core/supervisor.js";
import { ReviewerRoundError } from "../../dist/agents/reviewer.js";
import { createAppContext } from "../../dist/app/context.js";
import { MAX_SLICES, SLICE_FANOUT_CONCURRENCY, SLICE_FANOUT_MIN_CHARS, SLICE_INLINE_MAX_CHARS } from "../../dist/core/change-slices.js";
import { ChangeCoverage, COVERAGE_PASS_MAX_CHARS, hunkChars } from "../../dist/core/change-coverage.js";
import { OVERSIZED_DIFF_BYTES, diffBodyBytes } from "../../dist/changes/filter.js";
import { parseUnifiedDiff } from "../../dist/changes/diff.js";
import { createTempGitRepo, git, readWholeDiff, submitVerdictWithEvidence } from "../fixtures/helpers.js";

/**
 * Model-free coverage of the slice fan-out (ADR 0027) through `findIssues`
 * with scripted sessions: the trigger, one session per slice under the
 * concurrency cap, inline delivery as coverage evidence, the leftover handed
 * to coverage passes, the shared round composition, and failure tolerance.
 */

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Added lines a file gets in the change. 194 lines is about 11,300 diff characters: two files fit a slice and three do not, with room to spare either way; four files stay under the fan-out threshold and five are over it. */
const LINES = 194;

/**
 * A repo whose change adds one hunk to each of `files`: three context lines and `lines` added lines of a fixed width. A descriptor is a name (under src/) or null for the next default name, with an optional line count.
 */
function setupSliceRepo(files, prefix = "pir-slice-fanout-") {
  const repo = createTempGitRepo(prefix);
  const specs = files.map((file, index) => {
    const descriptor = typeof file === "object" && file !== null ? file : { name: file ?? `f${String(index).padStart(2, "0")}` };
    return { name: `${descriptor.name}.ts`, lines: descriptor.lines ?? LINES };
  });
  const base = "// base line 1\n// base line 2\n// base line 3\n";
  const added = (name, count) => Array.from({ length: count }, (_, index) => `export const value${name.replace(/\.ts$/, "")}_${String(index).padStart(4, "0")} = "${"v".repeat(24)}";\n`).join("");
  for (const spec of specs) repo.write(`src/${spec.name}`, base);
  repo.commit("init");
  for (const spec of specs) repo.write(`src/${spec.name}`, `${base}${added(spec.name, spec.lines)}`);
  repo.commit("large change");
  return repo;
}

/**
 * A repo whose one file changed in many hunks spread down it — `hunks` of `lines` added lines each, with base lines kept between them — the ordinary shape of an oversized diff: large in total, no hunk too large for a prompt.
 */
function setupManyHunkRepo({ hunks, lines }, prefix = "pir-slice-fanout-hunks-") {
  const repo = createTempGitRepo(prefix);
  const base = [];
  for (let hunk = 0; hunk < hunks; hunk++) for (let line = 0; line < 12; line++) base.push(`// base ${hunk}_${line}`);
  repo.write("src/many.ts", `${base.join("\n")}\n`);
  repo.commit("init");
  const added = (hunk) => Array.from({ length: lines }, (_, index) => `export const value${String(hunk).padStart(2, "0")}_${String(index).padStart(4, "0")} = "${"v".repeat(24)}";\n`).join("");
  const changed = [];
  for (let hunk = 0; hunk < hunks; hunk++) {
    for (let line = 0; line < 6; line++) changed.push(`// base ${hunk}_${line}`);
    changed.push(added(hunk).trimEnd());
    for (let line = 6; line < 12; line++) changed.push(`// base ${hunk}_${line}`);
  }
  repo.write("src/many.ts", `${changed.join("\n")}\n`);
  repo.commit("many hunks");
  return repo;
}

const F = (index) => `src/f${String(index).padStart(2, "0")}.ts`;

/** Raw diff characters of each changed file of the repo's last commit, measured as the ledger measures an inlined hunk — so every expected count below is derived, not spelled out. */
function diffChars(repo) {
  const files = parseUnifiedDiff(git(repo.dir, ["diff", "--no-color", "-M", "-U3", "HEAD^", "HEAD"])).files;
  return new Map(files.map((file) => [file.path, file.hunks.reduce((total, hunk) => total + hunkChars(hunk.header, hunk.lines), 0)]));
}
const sum = (chars, ...paths) => paths.reduce((total, file) => total + chars.get(file), 0);
/** The progress line that reports a plan of `slices`, each a list of files. */
function expectedPlan(chars, slices) {
  const sizes = slices.map((files) => ({ files: files.length, chars: sum(chars, ...files) }));
  const largest = sizes.reduce((one, other) => (other.chars > one.chars ? other : one));
  return `slice fan-out: ${slices.flat().length} reviewed file(s), ${sizes.reduce((total, size) => total + size.chars, 0)} diff characters → ${slices.length} slice(s), largest ${largest.chars} characters in ${largest.files} file(s)`;
}
/** The progress line of one slice session that starts. */
const expectedSliceLine = (chars, index, total, files, retry = false) => `slice ${index}/${total}${retry ? " (retry)" : ""}: ${files.length} file(s), ${sum(chars, ...files)} diff characters delivered inline`;

/** The slice section of a prompt: its position, how many slices there are, the files it owns, and — for a part of an oversized diff — which part it is. Null for a prompt that is not a slice session's. */
function sliceOf(prompt) {
  const intro = prompt.split("\n\n").find((block) => block.startsWith("SLICE "));
  if (!intro) return null;
  const [head, ...bullets] = intro.split("\n");
  const match = /^SLICE (\d+) OF (\d+): this change is large, so its review is split into (\d+) parallel sessions, one per slice of the diff\. (?:This session owns the (\d+) file\(s\) below\.|This session owns part (\d+) of (\d+) of the diff of the (\d+) file\(s\) below: too large for one prompt, it is delivered to (\d+) of the parallel sessions, a contiguous part to each, and this one is accountable for the lines delivered here\.)/.exec(head);
  assert.ok(match, head);
  assert.equal(match[3], match[2], "as many sessions as slices");
  const count = Number(match[4] ?? match[7]);
  assert.equal(count, bullets.length, "one bullet per owned file");
  if (match[5] !== undefined) assert.equal(match[8], match[6], "the diff is delivered to as many sessions as there are parts");
  return {
    index: Number(match[1]),
    total: Number(match[2]),
    files: bullets.map((line) => JSON.parse(line.slice(2, line.lastIndexOf(" [")))),
    ...(match[5] === undefined ? {} : { part: { number: Number(match[5]), of: Number(match[6]) } }),
  };
}

/** The diff block a slice session or a coverage pass delivers, from its label to its end mark. */
function deliveredBlock(prompt) {
  const label = prompt.indexOf("=== SLICE DIFF") === -1 ? "=== UNREAD DIFF" : "=== SLICE DIFF";
  const end = label === "=== SLICE DIFF" ? "=== END SLICE DIFF ===" : "=== END UNREAD DIFF ===";
  const start = prompt.indexOf(label);
  assert.ok(start !== -1, "the prompt carries a delivered diff block");
  return prompt.slice(start, prompt.indexOf(end, start) + end.length);
}
const blockFiles = (block) => [...block.matchAll(/^## "([^"]+)" \[/gm)].map((match) => match[1]);
/** The raw diff lines a delivered block carries: its hunks' bodies, without the file headers, the hunk headers and the prompt's own notes. */
const rawLinesOf = (block) => block.split("\n").filter((line) => /^[+-]|^ /.test(line) && !line.startsWith("=== "));

/**
 * The parts the fan-out delivers one file's diff in, derived through the coverage ledger's own packing on an untouched ledger of the repo's change: how many raw diff lines each part carries. `limit` stops after that many parts, as the fan-out's slice budget does.
 */
function expectedParts(repo, path, limit = Number.POSITIVE_INFINITY) {
  const files = parseUnifiedDiff(git(repo.dir, ["diff", "--no-color", "-M", "-U3", "HEAD^", "HEAD"])).files;
  const ledger = new ChangeCoverage({ files });
  const lines = [];
  for (let chunk = ledger.nextCoveragePass({ maxChars: SLICE_INLINE_MAX_CHARS, maxHunks: Number.POSITIVE_INFINITY, paths: new Set([path]) });
    chunk && lines.length < limit;
    chunk = ledger.nextCoveragePass({ maxChars: SLICE_INLINE_MAX_CHARS, maxHunks: Number.POSITIVE_INFINITY, paths: new Set([path]) })) {
    lines.push(chunk.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0));
    for (const hunk of chunk.hunks) ledger.recordHunk(hunk.path, hunk.hunkIndex, hunk.lines.length, hunk.offset);
  }
  return lines;
}

/**
 * Read at head the new-side region of every hunk a prompt delivers, hunk by hunk — the read check's own ask — without paging anything.
 */
async function readDeliveredRegions(tool, prompt) {
  const block = deliveredBlock(prompt);
  const files = [...block.matchAll(/^## "([^"]+)" \[/gm)];
  for (const [index, file] of files.entries()) {
    const section = block.slice(file.index, files[index + 1]?.index ?? block.length);
    for (const match of section.matchAll(/@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/g)) {
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      await tool("read_code").execute({ path: file[1], revision: "head", startLine: start, endLine: start + Math.max(count, 1) - 1 });
    }
  }
}

/** Read every owned file at head — what a slice session's finish_round requires — without paging anything. */async function readOwned(tool, prompt) {
  for (const file of sliceOf(prompt).files) await tool("read_code").execute({ path: file });
}

const FINISH = { summary: "nothing to report", nextFocus: [], needsMoreRounds: false };

/** Call finish_round until it is accepted: a session that has not read its delivered regions is refused, at most twice. */
async function finishUntilAccepted(tool, params = FINISH) {
  for (let call = 0; call < 10; call++) {
    const result = await tool("finish_round").execute(params);
    if (result.terminate) return result;
  }
  throw new Error("finish_round was refused ten times");
}

/** A verifier that confirms its candidate the way the evidence gate requires: one pinned head read of the candidate's first anchor, cited in the rationale. */
const confirmAll = async (tool, prompt) => {
  const file = /"path":"([^"]+)"/.exec(prompt)?.[1];
  assert.ok(file, "the candidate names an anchor path");
  await submitVerdictWithEvidence(tool, { verdict: "confirmed", rationale: "traced it", confidence: 0.9 }, file);
};

/**
 * Scripted session factory. `reviewer(tool, prompt)` plays the reviewer and `verifier(tool, prompt)` the verifier, both optional; `usage` gives every session that fixed measured usage; `assistantText` is what a session reports as its last assistant text, which a test that measures a prompt's estimate alone sets to the empty string. Every prompt is recorded. With `writeTranscripts`, a session writes a file where the real session factory writes its transcript — only a real session writes one, so this is what makes a transcript's path and name observable here.
 */
class FakeSessionFactory {
  constructor({ reviewer, verifier, usage, writeTranscripts = false, assistantText = "fake assistant text" } = {}) {
    this.reviewer = reviewer;
    this.verifier = verifier;
    this.usage = usage;
    this.writeTranscripts = writeTranscripts;
    this.assistantText = assistantText;
    this.sessions = [];
  }
  async createSession(config) {
    const factory = this;
    return {
      config,
      async prompt(text) {
        factory.sessions.push({ role: config.systemRole, prompt: text });
        if (factory.writeTranscripts && config.transcriptFile) writeFileSync(config.transcriptFile, JSON.stringify({ systemRole: config.systemRole, promptLength: text.length }));
        const tool = (name) => {
          const found = config.tools.find((entry) => entry.name === name);
          if (!found) throw new Error(`tool not found in fake session: ${name}`);
          return found;
        };
        if (config.systemRole === "code reviewer" && factory.reviewer) await factory.reviewer(tool, text);
        else if (config.systemRole === "finding verifier" && factory.verifier) await factory.verifier(tool, text);
      },
      getLastAssistantText: () => factory.assistantText,
      getLastAssistantError: () => undefined,
      ...(factory.usage ? { getUsage: () => ({ inputTokens: factory.usage - 10, outputTokens: 10, totalTokens: factory.usage }) } : {}),
      dispose() {},
    };
  }
  get reviewerPrompts() { return this.sessions.filter((session) => session.role === "code reviewer").map((session) => session.prompt); }
  get verifierPrompts() { return this.sessions.filter((session) => session.role === "finding verifier").map((session) => session.prompt); }
}

/** One review over a fresh context, with progress events captured; the repo and its memory are cleaned up when the run settles. */
async function run(repo, factory, options, events = [], extra = {}) {
  const review = await start(repo, factory, options, events, extra);
  try {
    return await review.done;
  } finally {
    review.cleanup();
  }
}

/** Like `run`, but leaves the repo and its transcripts in place until the caller calls `cleanup()`. */
async function start(repo, factory, options, events = [], extra = {}) {
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
  const done = findIssues({
    repoRoot: repo.dir,
    memory: ctx.memory,
    codeMap: extra.codeMap ?? ctx.codeMap,
    factory,
    options,
    ...(events ? { onProgress: (event) => events.push(event) } : {}),
  });
  return { done, ctx, cleanup() { ctx.memory.close(); repo.cleanup(); } };
}

/** The manifest of a run whose transcripts stayed under the repo: one run directory, one run.json. */
function manifestOf(repo) {
  const runDirs = readdirSync(path.join(repo.dir, "transcripts"));
  assert.equal(runDirs.length, 1, "one run's transcripts");
  return JSON.parse(readFileSync(path.join(repo.dir, "transcripts", runDirs[0], "run.json"), "utf8"));
}
const transcriptNames = (repo) => readdirSync(path.join(repo.dir, "transcripts", readdirSync(path.join(repo.dir, "transcripts"))[0]));
/** A prompt with its two commit ids erased, so the same change in two repos compares equal. */
const withoutShas = (prompt) => prompt.replace(/[0-9a-f]{40}/g, "<commit>");

const messages = (events) => events.map((event) => event.message);
const sliceLinesOf = (events) => messages(events).filter((message) => /^slice \d+\/\d+/.test(message));
const passEvents = (events) => messages(events).filter((message) => /^coverage pass \d+:/.test(message));
const planLine = (events) => messages(events).find((message) => message.startsWith("slice fan-out: "));

/** A candidate anchored at the first added line of `path`: a distinct defect per `key`. */
function candidate(key, path, overrides = {}) {
  return {
    title: `defect ${key}`, claim: `defect ${key}: the value reader skips its guard`, trigger: `reading ${key}`,
    category: "correctness", severity: "P1", entityKey: `Value.${key}`,
    anchors: [{ path, startLine: 4 }],
    evidence: [{ kind: "code", path, startLine: 4, excerpt: "export const" }],
    ...overrides,
  };
}

/** Read one file at head to its end: read_code pages at 240 lines and names its continuation. A pass that continues a hunk is asked for the lines it delivers, which can lie deep in the file, so a compliant pass reads a delivered file whole. */
async function readWholeFile(tool, path) {
  let request = { path };
  for (let page = 0; page < 100; page++) {
    const { text } = await tool("read_code").execute(request);
    const continuation = /^truncated: (?:true|false); continuation: (.+)$/m.exec(text)?.[1];
    if (continuation === "null") return;
    assert.ok(continuation, `read_code names its continuation:\n${text}`);
    request = JSON.parse(continuation);
  }
  throw new Error(`read_code never reached the end of ${path}`);
}

/** A reviewer that ends every session without leaving a pass behind: a slice session reads its owned files, a pass reads its delivered files, a general session pages the whole diff. */
async function cooperative(tool, prompt) {
  if (sliceOf(prompt)) await readOwned(tool, prompt);
  else if (prompt.includes("COVERAGE PASS")) {
    for (const file of blockFiles(deliveredBlock(prompt))) await readWholeFile(tool, file);
  } else {
    await readWholeDiff(tool);
  }
  await tool("finish_round").execute(FINISH);
}

/** The ledger counts of a fixture where every file is one hunk. */
const coverage = (total, covered) => ({ hunksTotal: total, hunksCovered: covered, filesTotal: total, filesCovered: covered });

// ---------------------------------------------------------------------------
// The trigger
// ---------------------------------------------------------------------------

test("slice fan-out: below the threshold the default runs one general session with an unchanged prompt, and so does --slices off on a large change", async () => {
  // Four files, about 45,000 characters: under the character threshold, and four files is far under the file threshold.
  const small = setupSliceRepo([null, null, null, null]);
  const events = [];
  const factory = new FakeSessionFactory({ reviewer: cooperative });
  const outcome = await run(small, factory, { maxRounds: 1 }, events);
  assert.equal(factory.reviewerPrompts.length, 1, "one general session");
  const prompt = factory.reviewerPrompts[0];
  assert.equal(prompt.includes("SLICE"), false);
  assert.ok(prompt.includes("Start with get_change, then investigate highest-risk changed behavior first."));
  assert.ok(prompt.includes("ACCOUNT FOR EVERY CHANGED FILE: before finish_round"));
  assert.deepEqual(sliceLinesOf(events), []);
  assert.equal(planLine(events), undefined, "no fan-out, no plan line");
  assert.equal(outcome.rounds[0].slices, undefined);
  assert.deepEqual(outcome.sliceFailures, []);
  assert.equal(outcome.incomplete, false);
  assert.equal(outcome.rounds.length, 1, "the session read the whole diff, so no pass follows");

  // The same change with the switch off is the same run, prompt for prompt — up to the two commit ids, which two repos cannot share.
  const smallOff = setupSliceRepo([null, null, null, null]);
  const offFactory = new FakeSessionFactory({ reviewer: cooperative });
  await run(smallOff, offFactory, { maxRounds: 1, slices: "off" });
  assert.equal(withoutShas(offFactory.reviewerPrompts[0]), withoutShas(prompt), "a change below the threshold ignores the switch");

  // A large change with `slices: "off"` is the pre-fan-out review: one general session that pages the diff itself, with discovery's prompt.
  const large = setupSliceRepo(Array(9).fill(null));
  const largeFactory = new FakeSessionFactory({ reviewer: cooperative });
  const largeEvents = [];
  const largeOutcome = await run(large, largeFactory, { maxRounds: 1, slices: "off" }, largeEvents);
  assert.equal(largeFactory.reviewerPrompts.length, 1, "one general session");
  for (const marker of ["SLICE", "ACCOUNT FOR EVERY FILE YOU OWN", "You own the files the slice section names", "reporting cap is shared", "needsMoreRounds is true only for"]) {
    assert.equal(largeFactory.reviewerPrompts[0].includes(marker), false, marker);
  }
  assert.ok(largeFactory.reviewerPrompts[0].includes("Start with get_change, then investigate highest-risk changed behavior first."));
  assert.equal(planLine(largeEvents), undefined);
  assert.equal(largeOutcome.rounds[0].slices, undefined);
  assert.deepEqual(largeOutcome.sliceFailures, []);
});

test("slice fan-out: a large change reports its plan in one progress line — by the character rule, and by the file rule", async () => {
  const probeRepo = setupSliceRepo([null]);
  const probe = diffChars(probeRepo);
  probeRepo.cleanup();
  assert.ok(SLICE_FANOUT_MIN_CHARS < 5 * probe.get(F(0)), "five files are over the character threshold");
  assert.ok(SLICE_FANOUT_MIN_CHARS > 4 * probe.get(F(0)), "four are not");
  // Five files: two to a slice, so three slices, the last one alone. The diff is measured before the run, which removes the repo when it settles.
  const byChars = setupSliceRepo(Array(5).fill(null));
  const chars = diffChars(byChars);
  const events = [];
  const factory = new FakeSessionFactory({ reviewer: cooperative });
  const outcome = await run(byChars, factory, { maxRounds: 1 }, events);
  assert.equal(planLine(events), expectedPlan(chars, [[F(0), F(1)], [F(2), F(3)], [F(4)]]));
  assert.equal(factory.reviewerPrompts.length, 3);
  assert.deepEqual(outcome.rounds[0].slices, { total: 3, failed: [] });

  // Thirty small files: about 560 characters each, 16,800 in all — under the character threshold, over the file one (more than 24 files, at least 12,000 characters).
  const repo = createTempGitRepo("pir-slice-fanout-files-");
  const line = (index, line) => `export const value${index}_${line} = "${"v".repeat(24)}";\n`;
  for (let index = 0; index < 30; index++) repo.write(`src/g${String(index).padStart(2, "0")}.ts`, "// base\n");
  repo.commit("init");
  for (let index = 0; index < 30; index++) repo.write(`src/g${String(index).padStart(2, "0")}.ts`, `// base\n${Array.from({ length: 10 }, (_, which) => line(index, which)).join("")}`);
  repo.commit("many small files");
  try {
    const fileEvents = [];
    const fileOutcome = await run(repo, new FakeSessionFactory({ reviewer: cooperative }), { maxRounds: 1 }, fileEvents);
    assert.match(planLine(fileEvents), /^slice fan-out: 30 reviewed file\(s\), \d+ diff characters → 2 slice\(s\), largest \d+ characters in 16 file\(s\)$/);
    assert.deepEqual(fileOutcome.rounds[0].slices, { total: 2, failed: [] });
    assert.deepEqual(fileOutcome.rounds[0].coverage, coverage(30, 30));
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Round 1: one session per slice
// ---------------------------------------------------------------------------

test("slice fan-out: round 1 is one session per slice, at most four at once, each owning its own files and delivering only their diff", async () => {
  // Nineteen files: nine slices of two and one of one — more slices than the pool holds, so the cap is exercised.
  const repo = setupSliceRepo(Array(19).fill(null));
  const chars = diffChars(repo);
  let active = 0;
  let peak = 0;
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      await cooperative(tool, prompt);
      active -= 1;
    },
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  const prompts = factory.reviewerPrompts;
  assert.equal(prompts.length, 10, "one session per slice, and no other reviewer session");
  const slices = prompts.map(sliceOf);
  assert.deepEqual(slices.map((slice) => [slice.index, slice.total]), Array.from({ length: 10 }, (_, index) => [index + 1, 10]), "sessions are dispatched and listed in slice order");
  // The pool is exactly full: four sessions overlap, and the fifth waits for one of them.
  assert.equal(peak, SLICE_FANOUT_CONCURRENCY, `exactly the slice pool's width runs at once (peak ${peak})`);
  // Every file is owned by exactly one slice, contiguous in path order.
  const owned = slices.flatMap((slice) => slice.files);
  assert.deepEqual(owned, Array.from({ length: 19 }, (_, index) => F(index)));
  assert.equal(new Set(owned).size, 19);
  // A slice's prompt delivers its own files' hunks — all of them, and nothing from another slice — while it still sees the whole change's file list and the discovery round's rules.
  for (const [index, prompt] of prompts.entries()) {
    const block = deliveredBlock(prompt);
    assert.deepEqual(blockFiles(block), slices[index].files, `slice ${index + 1} delivers exactly its files`);
    assert.equal(block.match(/^hunkIndex: /gm).length, slices[index].files.length, "one hunk a file here, all delivered");
    assert.match(block, /\+export const value/);
    assert.ok(prompt.includes("CHANGED FILES (all 19 files in this change; path, status, churn)"));
    assert.ok(prompt.includes("Review round 1 of at most 1."));
    assert.equal(prompt.includes("COVERAGE PASS"), false);
  }
  // One progress line a slice session, after the plan's.
  const planned = slices.map((slice) => slice.files);
  assert.equal(planLine(events), expectedPlan(chars, planned));
  assert.deepEqual(sliceLinesOf(events), planned.map((owned, index) => expectedSliceLine(chars, index + 1, 10, owned)));
  // Delivered hunks are coverage evidence: nothing was paged, every hunk is covered at the end of round 1, and no pass follows.
  assert.deepEqual(passEvents(events), []);
  assert.equal(outcome.rounds.length, 1);
  assert.deepEqual(outcome.rounds[0].coverage, coverage(19, 19));
  assert.deepEqual(outcome.rounds[0].slices, { total: 10, failed: [] });
  assert.equal(outcome.stoppedBecause, "reviewer signaled completion");
  assert.equal(outcome.incomplete, false);
  assert.deepEqual(outcome.sliceFailures, []);
});

test("slice fan-out: delivered hunks count as covered although the session never reads them — the delivery is the read", async () => {
  const repo = setupSliceRepo(Array(5).fill(null));
  const factory = new FakeSessionFactory({
    // Every slice session refuses to read: finish_round is refused twice and accepted on the third call.
    reviewer: async (tool, prompt) => {
      assert.ok(sliceOf(prompt));
      const results = [];
      for (let call = 0; call < 3; call++) results.push(await tool("finish_round").execute(FINISH));
      assert.match(results[0].text, /^ERROR: Slice \d+ incomplete: the new-side regions of delivered hunks in these files were not read at head in this session: /);
      assert.equal(results[2].terminate, true);
    },
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  assert.equal(factory.reviewerPrompts.length, 3);
  assert.deepEqual(passEvents(events), [], "nothing is left for a pass");
  assert.deepEqual(outcome.rounds[0].coverage, coverage(5, 5));
  assert.equal(outcome.incomplete, false);
});

test("slice fan-out: what a slice's prompt cannot hold under the inline cap is left for coverage passes, which deliver it after the fan-out", async () => {
  // One file of about 51,000 characters: over the fan-out threshold, so one slice — and more than the inline cap, so its prompt takes a leading part of the hunk.
  const repo = setupSliceRepo([{ name: "big", lines: 900 }]);
  assert.ok(COVERAGE_PASS_MAX_CHARS < SLICE_INLINE_MAX_CHARS, "a slice may inline more than one pass would");
  assert.ok(diffChars(repo).get("src/big.ts") > SLICE_FANOUT_MIN_CHARS);
  // The slice session reads nothing — finish_round is refused twice and accepted on the third call — so its leftover is the ledger's to deliver.
  const factory = new FakeSessionFactory({ reviewer: async (tool) => { await finishUntilAccepted(tool); } });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  assert.deepEqual(factory.reviewerPrompts.map((prompt) => (sliceOf(prompt) ? "slice" : "pass")), ["slice", "pass"]);
  const slicePrompt = factory.reviewerPrompts[0];
  assert.deepEqual(sliceOf(slicePrompt).files, ["src/big.ts"]);
  const block = deliveredBlock(slicePrompt);
  // The ledger sizes a delivery as the hunk's header plus its raw lines: the delivery never exceeds the cap, and one more line would not have fit.
  const header = block.match(/^hunkIndex: 0; (.*)$/m)[1];
  const lines = block.split("\n").filter((line) => /^[+-]|^ /.test(line) && !line.startsWith("=== "));
  const deliveredChars = hunkChars(header, lines);
  assert.ok(deliveredChars <= SLICE_INLINE_MAX_CHARS, `the delivery is ${deliveredChars} characters`);
  assert.ok(deliveredChars + lines[lines.length - 1].length + 1 > SLICE_INLINE_MAX_CHARS, "one more line would not fit");
  assert.match(slicePrompt, / They count as read now: do not page or re-read the delivered lines\. 1 hunk\(s\) of your files did not fit this prompt: coverage passes deliver them after this round, so page one with get_change only when a specific question about your files needs it\./);
  assert.match(block, /\n\[… \d+ more raw line\(s\) of this hunk continue in a later pass; do not page ahead\.\]\n=== END SLICE DIFF ===$/);
  assert.equal(sliceLinesOf(events)[0], `slice 1/1: 1 file(s), ${deliveredChars} diff characters delivered inline (1 hunk(s) left for coverage passes)`);
  // Round 1 delivered the hunk only in part, so it is not covered yet; the pass delivers the rest, framed as a continuation.
  assert.deepEqual(outcome.rounds.map((round) => round.coverage.hunksCovered), [0, 1]);
  assert.deepEqual(passEvents(events), ["coverage pass 1: delivering 1 unread diff hunk(s) across 1 file(s) (1 of 1 unread)"]);
  const passPrompt = factory.reviewerPrompts[1];
  assert.match(passPrompt, /COVERAGE PASS 1: earlier rounds ended without reading 1 of 1 diff hunk\(s\) in this change\./);
  const rest = deliveredBlock(passPrompt);
  assert.match(rest, /^=== UNREAD DIFF[^\n]*\n## "src\/big\.ts" \[modified\]\nhunkIndex: 0; [^\n]*\n\[… the first \d+ raw line\(s\) of this hunk were delivered by an earlier pass\.\]\n\+/);
  assert.ok(rest.length < COVERAGE_PASS_MAX_CHARS, "the remainder fits one pass");
  assert.deepEqual(outcome.rounds[0].slices, { total: 1, failed: [] });
  assert.deepEqual(outcome.rounds.at(-1).coverage, coverage(1, 1));
  assert.equal(outcome.rounds.at(-1).coveragePass, true);
  assert.equal(outcome.incomplete, false);
});

test("slice fan-out: a leftover the slice session covers by its own head read needs no pass — the ledger's read rule holds in a fan-out round too", async () => {
  // The same file, and a compliant session: it reads its owned file at head, as its finish_round requires.
  const repo = setupSliceRepo([{ name: "big", lines: 900 }]);
  const factory = new FakeSessionFactory({ reviewer: cooperative });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  assert.equal(factory.reviewerPrompts.length, 1);
  assert.deepEqual(passEvents(events), [], "a head read that touches a hunk covers it, in a slice round as in any other; nothing is left for a pass");
  assert.deepEqual(outcome.rounds.map((round) => round.coverage), [coverage(1, 1)]);
  assert.equal(outcome.incomplete, false);
});

test("slice fan-out: only a large file's remainder goes to a pass; the small files beside it are covered by their own slice", async () => {
  // Path order: f00 (large), f01, f02. The large file is a slice of its own; the two small ones share another.
  const repo = setupSliceRepo([{ name: "f00", lines: 900 }, "f01", "f02"]);
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      // The large file's slice session reads nothing; every other session is compliant.
      if (sliceOf(prompt)?.files.includes(F(0))) return finishUntilAccepted(tool);
      await cooperative(tool, prompt);
    },
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  assert.deepEqual(factory.reviewerPrompts.map(sliceOf).filter(Boolean).map((slice) => slice.files), [[F(0)], [F(1), F(2)]]);
  assert.deepEqual(outcome.rounds[0].coverage, coverage(3, 2), "the large file's hunk is delivered only in part");
  assert.deepEqual(passEvents(events), ["coverage pass 1: delivering 1 unread diff hunk(s) across 1 file(s) (1 of 3 unread)"]);
  assert.deepEqual(blockFiles(deliveredBlock(factory.reviewerPrompts.at(-1))), [F(0)], "the pass delivers only the large file's remainder");
  assert.deepEqual(outcome.rounds.at(-1).coverage, coverage(3, 3));
});

// ---------------------------------------------------------------------------
// An oversized diff (ADR 0004 Part I as amended): too large for one prompt is
// no longer a reason to withhold a file. Its slice is delivered in parts, a
// session per part, in round 1; only what the fan-out has no slice for is
// left to the passes. The 900-line file above is large and not oversized: its
// leftover is the passes' still, which is what keeps the two regimes apart.
// ---------------------------------------------------------------------------

/** A single file whose diff is past the oversized mark: about 58 bytes a raw line, so 3,600 lines are about 209,000. */
const OVERSIZED_LINES = 3600;

test("slice fan-out: an oversized diff is reviewed in round 1 — one session per contiguous part, each owning its lines, none left for a pass", async () => {
  const repo = setupSliceRepo([{ name: "big", lines: OVERSIZED_LINES }]);
  const [file] = parseUnifiedDiff(git(repo.dir, ["diff", "--no-color", "-M", "-U3", "HEAD^", "HEAD"])).files;
  assert.ok(diffBodyBytes(file) > OVERSIZED_DIFF_BYTES, `the diff is ${diffBodyBytes(file)} bytes: past the mark that used to exclude it`);
  const parts = expectedParts(repo, "src/big.ts");
  assert.ok(parts.length > 1 && parts.length < MAX_SLICES, `the diff takes ${parts.length} parts`);
  // Read before the run: `run` removes the repo when the review settles.
  const chars = diffChars(repo).get("src/big.ts");
  // No session reads a line: each is refused twice and accepted on the third call, so coverage here is delivery alone.
  const factory = new FakeSessionFactory({ reviewer: async (tool) => { await finishUntilAccepted(tool); } });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  assert.equal(factory.reviewerPrompts.length, parts.length, "one session a part, and no pass");
  const slices = factory.reviewerPrompts.map(sliceOf);
  assert.deepEqual(slices.map((slice) => slice.part), parts.map((_count, index) => ({ number: index + 1, of: parts.length })));
  assert.ok(slices.every((slice, index) => slice.index === index + 1 && slice.total === parts.length && slice.files.length === 1 && slice.files[0] === "src/big.ts"));
  assert.equal(planLine(events), `slice fan-out: 1 reviewed file(s), ${chars} diff characters → ${parts.length} slice(s), largest ${chars} characters in 1 file(s) — 1 oversized diff(s) delivered in ${parts.length} part(s)`);
  // The parts are contiguous and exhaustive: laid end to end, their raw lines are the hunk's.
  const delivered = factory.reviewerPrompts.map((prompt) => rawLinesOf(deliveredBlock(prompt)));
  assert.deepEqual(delivered.map((lines) => lines.length), parts);
  assert.deepEqual(delivered.flat(), file.hunks[0].lines);
  // Each part is bounded, and each names the sibling sessions its hunk continues from and into — every one of them, a run once there is more than one — never a pass, because none is needed.
  const linesBefore = (index) => delivered.slice(0, index).reduce((sum, lines) => sum + lines.length, 0);
  // Slice positions run 1-based over the parts; a run of one session is named by that session alone.
  const sessions = (first, last) => (first === last ? `slice ${first}` : `slices ${first}-${last}`);
  factory.reviewerPrompts.forEach((prompt, index) => {
    const block = deliveredBlock(prompt);
    assert.ok(hunkChars(file.hunks[0].header, delivered[index]) <= SLICE_INLINE_MAX_CHARS, "the part fits the inline cap");
    if (index > 0) assert.ok(block.includes(`[… the first ${linesBefore(index)} raw line(s) of this hunk were delivered to ${sessions(1, index)} of this round.]`), `part ${index + 1} says where its hunk started`);
    if (index < parts.length - 1) assert.ok(block.includes(`[… ${file.hunks[0].lines.length - linesBefore(index + 1)} more raw line(s) of this hunk are delivered to ${sessions(index + 2, parts.length)} of this round; do not page ahead.]`), `part ${index + 1} says where its hunk continues`);
    assert.doesNotMatch(block, /delivered by an earlier pass|continue in a later pass/);
    assert.equal(prompt.includes("did not fit this prompt"), false, "nothing is left for a pass, so nothing says so");
  });
  assert.deepEqual(sliceLinesOf(events), parts.map((_count, index) => `slice ${index + 1}/${parts.length}: 1 file(s), ${hunkChars(file.hunks[0].header, delivered[index])} diff characters delivered inline`));
  assert.deepEqual(passEvents(events), []);
  assert.deepEqual(outcome.rounds.map((round) => round.coverage), [coverage(1, 1)], "the hunk is covered when its last part lands, in round 1");
  assert.deepEqual(outcome.rounds[0].slices, { total: parts.length, failed: [] });
  assert.deepEqual(outcome.sliceFailures, []);
  assert.equal(outcome.incomplete, false);
});

test("slice fan-out: an oversized diff beside small files — every slice keeps its session, the parts take the spare slices, and positions run over all of them", async () => {
  // Path order: a00 (small), big (oversized), f02 (small) — `src/big.ts` sorts before `src/f00.ts` — so three plan slices, the middle one split.
  const repo = setupSliceRepo(["a00", { name: "big", lines: OVERSIZED_LINES }, "f02"]);
  const parts = expectedParts(repo, "src/big.ts").length;
  const chars = diffChars(repo);
  const small = ["src/a00.ts", "src/f02.ts"];
  const total = parts + 2;
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      // The small files' sessions are compliant; a part reads nothing and is refused twice.
      if (sliceOf(prompt)?.part) return finishUntilAccepted(tool);
      await cooperative(tool, prompt);
    },
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  const slices = factory.reviewerPrompts.map(sliceOf);
  assert.deepEqual(slices.map((slice) => [slice.index, slice.total, slice.files[0], slice.part?.number ?? 0]), [
    [1, total, small[0], 0],
    ...Array.from({ length: parts }, (_, index) => [index + 2, total, "src/big.ts", index + 1]),
    [total, total, small[1], 0],
  ]);
  const deliveredChars = factory.reviewerPrompts.slice(1, 1 + parts).map((prompt) => {
    const block = deliveredBlock(prompt);
    return hunkChars(block.match(/^hunkIndex: 0; (.*)$/m)[1], rawLinesOf(block));
  });
  assert.deepEqual(sliceLinesOf(events), [
    `slice 1/${total}: 1 file(s), ${chars.get(small[0])} diff characters delivered inline`,
    ...deliveredChars.map((count, index) => `slice ${index + 2}/${total}: 1 file(s), ${count} diff characters delivered inline`),
    `slice ${total}/${total}: 1 file(s), ${chars.get(small[1])} diff characters delivered inline`,
  ]);
  assert.equal(planLine(events), `slice fan-out: 3 reviewed file(s), ${sum(chars, ...small, "src/big.ts")} diff characters → ${total} slice(s), largest ${chars.get("src/big.ts")} characters in 1 file(s) — 1 oversized diff(s) delivered in ${parts} part(s)`);
  assert.deepEqual(passEvents(events), []);
  assert.deepEqual(outcome.rounds.map((round) => round.coverage), [coverage(3, 3)]);
  assert.equal(outcome.incomplete, false);
});

/** The raw lines each prompt delivered: by part for the fan-out's, in order for the passes' — what reaching a session is pinned with. */
const deliveredBy = (prompts) => {
  const parts = new Map();
  const passes = [];
  for (const prompt of prompts) {
    const part = sliceOf(prompt)?.part?.number;
    if (part) parts.set(part, rawLinesOf(deliveredBlock(prompt)));
    else if (!sliceOf(prompt)) passes.push(rawLinesOf(deliveredBlock(prompt)));
  }
  return { parts: [...parts.entries()].sort(([left], [right]) => left - right).map(([, lines]) => lines), passes };
};

test("slice fan-out: a part that fails twice is recorded like any slice — the run ends incomplete naming it, and a pass delivers its lines, those and no others", async () => {
  const repo = setupSliceRepo([{ name: "big", lines: OVERSIZED_LINES }]);
  const parts = expectedParts(repo, "src/big.ts").length;
  const failing = 3;
  assert.ok(parts > failing);
  // Read before the run: `run` removes the repo when the review settles.
  const [file] = parseUnifiedDiff(git(repo.dir, ["diff", "--no-color", "-M", "-U3", "HEAD^", "HEAD"])).files;
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      // The third part's two sessions record a candidate and then end without finish_round; every other session reads nothing.
      if (sliceOf(prompt)?.part?.number === failing) {
        await tool("record_candidate").execute(candidate("in-the-third-part", "src/big.ts"));
        return;
      }
      await finishUntilAccepted(tool);
    },
    verifier: confirmAll,
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  // Six sessions for the parts — five parts once, the third twice — then the passes that deliver what the third carried.
  assert.equal(factory.reviewerPrompts.filter((prompt) => sliceOf(prompt)).length, parts + 1);
  assert.deepEqual(outcome.sliceFailures.map((failure) => [failure.slice, failure.files, failure.unreadHunks]), [[failing, ["src/big.ts"], 0]], "recorded under its position, owning its file, with nothing left unread once the passes ran");
  assert.deepEqual(outcome.rounds[0].slices, { total: parts, failed: [failing] });
  // After the fan-out the third part's lines are nobody's, and the ledger says so; only the passes make the hunk covered.
  assert.deepEqual(outcome.rounds[0].coverage, coverage(1, 0));
  assert.deepEqual(outcome.rounds.at(-1).coverage, coverage(1, 1));
  assert.equal(outcome.incomplete, true, "no session reviewed the third part as its own");
  assert.equal(outcome.findings.length, 1, "what the failed part's sessions recorded was recovered and verified like any candidate");
  // What reached a session is pinned line by line: the parts lay end to end are the hunk, and the passes deliver the third part's lines again — exactly those, never the last part's.
  const { parts: delivered, passes } = deliveredBy(factory.reviewerPrompts);
  assert.equal(delivered.length, parts, "one delivery per part");
  assert.deepEqual(delivered.flat(), file.hunks[0].lines);
  assert.equal(passes.length, passEvents(events).length);
  assert.deepEqual(passes.flat(), delivered[failing - 1], "the passes deliver the failed part's lines, and no other part's");
  // Their block frames the hunk as one the parts delivered around: what precedes the delivery reached sessions already, and so did the lines after the gap.
  const before = delivered.slice(0, failing - 1).reduce((sum, lines) => sum + lines.length, 0);
  const after = delivered.slice(failing).reduce((sum, lines) => sum + lines.length, 0);
  const passPrompts = factory.reviewerPrompts.filter((prompt) => !sliceOf(prompt));
  assert.ok(passPrompts[0].includes(`[… the first ${before} raw line(s) of this hunk were delivered already — by an earlier pass, or by the slice sessions that reviewed this change in parallel.]`), "the first pass says where the hunk's earlier lines went");
  assert.ok(passPrompts.at(-1).includes(`[… the last ${after} raw line(s) of this hunk were delivered already — to the slice sessions that reviewed this change in parallel.]`), "the last pass says where the hunk's later lines went");
  assert.doesNotMatch(deliveredBlock(passPrompts.at(-1)), /continue in a later pass/, "nothing of the gap is left once the last pass was prompted");
});

test("slice fan-out: a failed part's lines are delivered again though every session read the file — a part's read covers its own lines, never another part's (dogfood F-258)", async () => {
  const repo = setupSliceRepo([{ name: "big", lines: OVERSIZED_LINES }]);
  const parts = expectedParts(repo, "src/big.ts").length;
  const failing = 3;
  assert.ok(parts > failing);
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      // Every session reads the whole file at head, the third part's two included; they then end without finish_round.
      await tool("read_code").execute({ path: "src/big.ts" });
      if (sliceOf(prompt)?.part?.number === failing) return;
      await finishUntilAccepted(tool);
    },
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  // A read that touches a hunk covers a hunk (ADR 0025), but a hunk delivered in parts is covered by delivery alone: had the reads counted, no pass would run and the third part's lines would reach no completing session.
  assert.deepEqual(outcome.rounds[0].coverage, coverage(1, 0), "the other parts' reads stand in for none of the third's lines");
  assert.ok(passEvents(events).length > 0);
  const { parts: delivered, passes } = deliveredBy(factory.reviewerPrompts);
  assert.equal(delivered.length, parts);
  assert.deepEqual(passes.flat(), delivered[failing - 1], "the passes deliver the third part's lines, and no other part's");
  assert.deepEqual(outcome.rounds.at(-1).coverage, coverage(1, 1));
  assert.deepEqual(outcome.sliceFailures.map((failure) => [failure.slice, failure.unreadHunks]), [[failing, 0]]);
  assert.equal(outcome.incomplete, true);

});



test("slice fan-out: an oversized diff of many hunks is delivered in parts of whole hunks, and a failed part's hunks are delivered again though its own sessions read them (dogfood F-259)", async () => {
  // Thirty hunks of 120 lines: about 209,000 bytes of diff, and no hunk past 7,000 characters.
  const repo = setupManyHunkRepo({ hunks: 30, lines: 120 });
  const [file] = parseUnifiedDiff(git(repo.dir, ["diff", "--no-color", "-M", "-U3", "HEAD^", "HEAD"])).files;
  assert.ok(diffBodyBytes(file) > OVERSIZED_DIFF_BYTES, `the diff is ${diffBodyBytes(file)} bytes: past the mark`);
  assert.ok(file.hunks.every((hunk) => hunkChars(hunk.header, hunk.lines) < SLICE_INLINE_MAX_CHARS), "no hunk is itself too large for a prompt");
  const parts = expectedParts(repo, "src/many.ts").length;
  const failing = 3;
  assert.ok(parts > failing, `the diff takes ${parts} parts`);
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      // Every session reads the regions of the hunks it was delivered, as the read check asks; the third part's two then end without finish_round — having read their own hunks.
      await readDeliveredRegions(tool, prompt);
      if (sliceOf(prompt)?.part?.number === failing) return;
      await finishUntilAccepted(tool);
    },
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  const { parts: delivered, passes } = deliveredBy(factory.reviewerPrompts);
  assert.equal(delivered.length, parts);
  assert.deepEqual(delivered.flat(), file.hunks.flatMap((hunk) => hunk.lines), "the parts lay end to end are the file's diff");
  const failedHunks = deliveredBlock(factory.reviewerPrompts.find((prompt) => sliceOf(prompt)?.part?.number === failing)).split("\n").filter((line) => line.startsWith("hunkIndex:")).length;
  assert.ok(failedHunks > 0 && failedHunks < file.hunks.length);
  // No hunk here was cut: the failed part carried whole hunks, and a read of them — by their own failed sessions, replayed as reads are — must not pass for their review.
  assert.deepEqual(outcome.rounds[0].coverage, { hunksTotal: file.hunks.length, hunksCovered: file.hunks.length - failedHunks, filesTotal: 1, filesCovered: 0 }, "after the fan-out the failed part's hunks are nobody's");
  assert.deepEqual(passes.length, passEvents(events).length);
  assert.deepEqual(passes.flat(), delivered[failing - 1], "the passes deliver the failed part's hunks again, and no other part's");
  assert.deepEqual(outcome.rounds.at(-1).coverage, { hunksTotal: file.hunks.length, hunksCovered: file.hunks.length, filesTotal: 1, filesCovered: 1 });
  assert.deepEqual(outcome.sliceFailures.map((failure) => [failure.slice, failure.files, failure.unreadHunks]), [[failing, ["src/many.ts"], 0]]);
  assert.equal(outcome.incomplete, true);
});
test("slice fan-out: an oversized diff gets the slices to spare and no more — sixteen at most, the rest to coverage passes though every part read the file", async () => {
  // About 14,000 lines: more than sixteen parts of the inline cap, so the fan-out stops at its budget and a pass carries the rest.
  const repo = setupSliceRepo([{ name: "big", lines: 14_000 }]);
  assert.ok(expectedParts(repo, "src/big.ts").length > MAX_SLICES, "the diff takes more parts than the fan-out has slices");
  const chars = diffChars(repo).get("src/big.ts");
  const [file] = parseUnifiedDiff(git(repo.dir, ["diff", "--no-color", "-M", "-U3", "HEAD^", "HEAD"])).files;
  // Every session reads the file at head. A read that touches a hunk covers a hunk (ADR 0025), but not one delivered in parts: the remainder no slice was spare for is the passes' all the same (dogfood F-258).
  const factory = new FakeSessionFactory({ reviewer: async (tool) => { await tool("read_code").execute({ path: "src/big.ts" }); await finishUntilAccepted(tool); } });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  const slices = factory.reviewerPrompts.map(sliceOf).filter(Boolean);
  assert.equal(slices.length, MAX_SLICES);
  assert.deepEqual(slices.map((slice) => slice.part), Array.from({ length: MAX_SLICES }, (_, index) => ({ number: index + 1, of: MAX_SLICES })));
  assert.equal(planLine(events), `slice fan-out: 1 reviewed file(s), ${chars} diff characters → ${MAX_SLICES} slice(s), largest ${chars} characters in 1 file(s) — 1 oversized diff(s) delivered in ${MAX_SLICES} part(s)`);
  // The last part is where the fan-out's budget ends: its prompt says the rest is the passes'.
  const last = factory.reviewerPrompts[MAX_SLICES - 1];
  assert.match(deliveredBlock(last), /\[… \d+ more raw line\(s\) of this hunk continue in a later pass; do not page ahead\.\]\n=== END SLICE DIFF ===$/);
  assert.match(last, / 1 hunk\(s\) of your files did not fit this prompt: coverage passes deliver them after this round/);
  assert.deepEqual(outcome.rounds[0].coverage, coverage(1, 0), "the parts' reads stand in for none of the remainder's lines");
  assert.ok(passEvents(events).length > 0);
  // Every line reached a session exactly once: the parts first, then the passes.
  const lines = factory.reviewerPrompts.map((prompt) => rawLinesOf(deliveredBlock(prompt)));
  assert.deepEqual(lines.flat(), file.hunks[0].lines);
  // Before the last part, each part's note names the sessions that carry what follows and says a pass delivers what they leave: the fan-out ran out of slices inside the hunk (dogfood F-260).
  const linesBefore = (index) => lines.slice(0, index).reduce((sum, part) => sum + part.length, 0);
  for (let index = 0; index < MAX_SLICES - 1; index++) {
    const sessions = index + 2 === MAX_SLICES ? `slice ${MAX_SLICES}` : `slices ${index + 2}-${MAX_SLICES}`;
    assert.ok(deliveredBlock(factory.reviewerPrompts[index]).includes(`[… ${file.hunks[0].lines.length - linesBefore(index + 1)} more raw line(s) of this hunk are delivered to ${sessions} of this round, and past them to a later pass; do not page ahead.]`), `part ${index + 1} says where its hunk continues, and that a pass finishes it`);
  }
  assert.deepEqual(outcome.rounds.at(-1).coverage, coverage(1, 1));
  assert.equal(outcome.incomplete, false);
});
test("slice fan-out: files that belong together share a slice — a definition with its changed call sites, a test with its source", async () => {
  const repo = createTempGitRepo("pir-slice-fanout-groups-");
  // Six files of 13,500 to 15,000 characters: the change is large, a pair fills most of a slice and a third file never fits beside one.
  const pack = (name) => Array.from({ length: 270 }, (_, index) => `export const ${name}_${String(index).padStart(4, "0")} = "${"v".repeat(24)}";\n`).join("");
  // Path order — the change's, and so the planner's: src/a.ts, src/c1.ts, src/c2.ts, src/d.ts, src/e.ts, tests/d.test.ts. Neither pair is adjacent (dogfood F-250): packing the files in that order alone, two to a slice, would give [a, c1], [c2, d], [e, tests/d.test.ts] — the plan this test must not see.
  for (const file of ["src/a.ts", "src/c1.ts", "src/c2.ts", "src/d.ts", "src/e.ts", "tests/d.test.ts"]) repo.write(file, "// base\n");
  repo.commit("init");
  repo.write("src/a.ts", `// base\nexport function run(): void {}\n${pack("a")}`);
  repo.write("src/c1.ts", `// base\n${pack("c1")}`);
  repo.write("src/c2.ts", `// base\n${pack("c2")}`);
  repo.write("src/d.ts", `// base\n${pack("d")}`);
  repo.write("src/e.ts", `// base\n${pack("e")}run();\n`);
  repo.write("tests/d.test.ts", `// base\n${pack("dTest")}`);
  repo.commit("coupled change");
  // A structural index: `run` is defined in src/a.ts, and its call site in the changed src/e.ts is a changed one.
  const codeMap = {
    kind: "codegraph", structuralQueries: true,
    async searchSymbols() { return []; }, async callees() { return []; }, async dependents() { return []; },
    async fileSymbols(file) { return { path: file, indexed: true, symbols: file === "src/a.ts" ? [{ name: "run", kind: "function", startLine: 2 }] : [], usedBy: [] }; },
    async callers(symbol, options) { return symbol === "run" && options.file === "src/a.ts" ? [{ name: "<module>", qualifiedName: "<module>", kind: "function", filePath: "src/e.ts", startLine: 168, callLine: 168 }] : []; },
  };
  const factory = new FakeSessionFactory({ reviewer: cooperative });
  const outcome = await run(repo, factory, { maxRounds: 1 }, [], { codeMap });
  assert.deepEqual(factory.reviewerPrompts.map(sliceOf).filter(Boolean).map((slice) => slice.files), [
    ["src/a.ts", "src/e.ts"],
    ["src/c1.ts", "src/c2.ts"],
    ["src/d.ts", "tests/d.test.ts"],
  ], "a stays with its call site e and d with the test of it, each group placed where its first file comes in the change; the two unrelated files between them make a slice of their own — a plan packing alone could not give, since it pairs neighbours");
  assert.match(deliveredBlock(factory.reviewerPrompts[0]), /^=== SLICE DIFF[^\n]*\n## "src\/a\.ts" \[modified\]/);
  assert.deepEqual(blockFiles(deliveredBlock(factory.reviewerPrompts[0])), ["src/a.ts", "src/e.ts"], "the slice's prompt delivers both coupled files and only those");
  assert.deepEqual(outcome.rounds[0].coverage, coverage(6, 6));
  assert.deepEqual(outcome.rounds[0].slices, { total: 3, failed: [] });
});

// ---------------------------------------------------------------------------
// The composed round
// ---------------------------------------------------------------------------

test("slice fan-out: candidates from every slice are deduplicated across slices and verified by one drain in the same round", async () => {
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      await readOwned(tool, prompt);
      const { index, files } = sliceOf(prompt);
      // Slices 1 and 2 file the same defect, each under its own category; slice 3 files one of its own.
      if (index === 1) await tool("record_candidate").execute(candidate("shared", files[0]));
      if (index === 2) await tool("record_candidate").execute(candidate("shared", files[0], { category: "security", severity: "P0", title: "shared, seen as security" }));
      if (index === 3) await tool("record_candidate").execute(candidate("own", files[0]));
      await tool("finish_round").execute(FINISH);
    },
    verifier: confirmAll,
  });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1 }, events);
  assert.equal(factory.reviewerPrompts.length, 3);
  assert.equal(factory.verifierPrompts.length, 2, "both surviving candidates are verified, once each");
  // Verified in the slice round's own drain: no further reviewer round, and no pass — the diff was delivered.
  assert.equal(outcome.rounds.length, 1);
  assert.deepEqual(passEvents(events), []);
  assert.deepEqual([outcome.rounds[0].candidates, outcome.rounds[0].fresh, outcome.rounds[0].confirmed], [3, 2, 2], "recorded 3, fresh 2: the cross-slice duplicate collapsed");
  assert.deepEqual(outcome.findings.map((finding) => [finding.title, finding.severity]), [["shared, seen as security", "P0"], ["defect own", "P1"]], "the more severe occurrence survived the collapse (dogfood F-135)");
  assert.deepEqual(outcome.rounds[0].coverage, coverage(6, 6));
  assert.equal(outcome.incomplete, false);
});

test("slice fan-out: every merged candidate gets a unique display id, every slice transcript keeps its own id map, and a collapsed duplicate's map points at its survivor", async () => {
  const savedEnv = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  // Three slices. Slice 1 files `own1` and `shared` (P1); slice 2 files the same `shared` defect as a P0; slice 3 files nothing. Each session's first candidate is its own F-101: the ids collide across slices by construction.
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({
    writeTranscripts: true,
    reviewer: async (tool, prompt) => {
      await readOwned(tool, prompt);
      const { index, files } = sliceOf(prompt);
      if (index === 1) await tool("record_candidate").execute(candidate("own1", files[0]));
      if (index < 3) await tool("record_candidate").execute(candidate("shared", files[1], index === 2 ? { category: "security", severity: "P0" } : {}));
      await tool("finish_round").execute(FINISH);
    },
    verifier: confirmAll,
  });
  const review = await start(repo, factory, { maxRounds: 1 });
  try {
    const outcome = await review.done;
    assert.deepEqual([outcome.rounds[0].candidates, outcome.rounds[0].fresh], [3, 2]);
    const files = transcriptNames(repo);
    for (const name of ["reviewer-r1-slice-1.json", "reviewer-r1-slice-2.json", "reviewer-r1-slice-3.json"]) assert.ok(files.includes(name), name);
    assert.equal(files.includes("reviewer-r1.json"), false, "a fan-out round has no general transcript");
    assert.ok(files.includes("verifier-r1-F-101.json") && files.includes("verifier-r1-F-102.json"), "verifier transcripts use the reassigned ids");
    const manifest = manifestOf(repo);
    const refs = manifest.sessions.filter((session) => session.slice !== undefined);
    assert.deepEqual(refs.map((session) => [session.file, session.transcriptFile, session.sessionKind, session.round, session.slice, session.sliceRetry, session.coveragePass]), [
      ["reviewer-r1-slice-1.json", "reviewer-r1-slice-1.json", "reviewer", 1, 1, undefined, undefined],
      ["reviewer-r1-slice-2.json", "reviewer-r1-slice-2.json", "reviewer", 1, 2, undefined, undefined],
      ["reviewer-r1-slice-3.json", "reviewer-r1-slice-3.json", "reviewer", 1, 3, undefined, undefined],
    ]);
    // The P0 is F-101, slice 1's own candidate F-102; slice 1's duplicate of the shared defect is folded onto the P0 instead of keeping its own id.
    assert.deepEqual(refs[0].idMap, [{ from: "F-101", to: "F-102" }, { from: "F-102", to: "F-101" }]);
    assert.deepEqual(refs[1].idMap, [{ from: "F-101", to: "F-101" }]);
    // A slice transcript links to the persisted findings of its own candidates only.
    assert.deepEqual(refs.map((session) => session.findingIdMap?.map((entry) => entry.to)), [["F-2", "F-1"], ["F-1"], undefined]);
    assert.equal(refs[2].idMap, undefined, "a slice that recorded nothing has no map");
    assert.deepEqual(manifest.rounds[0].slices, { total: 3, failed: [] });
    assert.equal(manifest.sliceFailures, undefined, "nothing failed");
    assert.equal(manifest.status, "completed");
  } finally {
    review.cleanup();
    process.env.PIR_TRANSCRIPTS = savedEnv;
  }
});

test("slice fan-out: the reporting cap is one budget shared across the slices, and an unlimited run has no cap to share", async () => {
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      await readOwned(tool, prompt);
      for (const key of ["a", "b"]) await tool("record_candidate").execute(candidate(`${sliceOf(prompt).index}-${key}`, sliceOf(prompt).files[0]));
      await tool("finish_round").execute(FINISH);
    },
    verifier: confirmAll,
  });
  const outcome = await run(repo, factory, { maxRounds: 1, maxFindings: 1 });
  assert.equal(factory.reviewerPrompts.length, 3);
  for (const prompt of factory.reviewerPrompts) {
    assert.ok(prompt.includes("At most 1 findings will be reported for this change: a ceiling, not a target. At most 1 report slots remain."));
    assert.ok(prompt.includes("You are one of 3 parallel sessions and the reporting cap is shared across all of them: report your slice's strongest distinct findings."));
  }
  // Six candidates were filed across the three slices; one slot is one slot, whichever slice filed. The drain verifies one and stops; the other five wait as pending candidates, as any round's unverified ones do.
  assert.equal(outcome.rounds[0].candidates, 6);
  assert.equal(factory.verifierPrompts.length, 1, "one verification: the cap bounds the whole round, not each slice");
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.pendingCandidates, 5);
  assert.equal(outcome.stoppedBecause, "max findings reached (1)");
  assert.equal(outcome.rounds.length, 1, "no second round and no pass once the cap is reached");
  assert.deepEqual(outcome.rounds[0].coverage, coverage(6, 6));

  const unlimited = setupSliceRepo(Array(6).fill(null));
  const unlimitedFactory = new FakeSessionFactory({ reviewer: cooperative });
  await run(unlimited, unlimitedFactory, { maxRounds: 1, maxFindings: null });
  assert.equal(unlimitedFactory.reviewerPrompts.length, 3);
  for (const prompt of unlimitedFactory.reviewerPrompts) {
    assert.ok(prompt.includes("There is no cap on reported findings for this change: report every distinct defect the evidence supports."));
    assert.ok(prompt.includes("You are one of 3 parallel sessions: report your slice's strongest distinct findings."));
    assert.equal(prompt.includes("the reporting cap is shared"), false);
  }
});

test("slice fan-out: a slice that asks for another round sends the next round a general session carrying every slice's summary, labelled by slice, and its labelled focus", async () => {
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      const slice = sliceOf(prompt);
      if (!slice) return cooperative(tool, prompt);
      await readOwned(tool, prompt);
      await tool("finish_round").execute({
        summary: `slice ${slice.index} done`, nextFocus: slice.index === 2 ? ["Value.reader guard"] : [],
        needsMoreRounds: slice.index === 2, coverage: [`read ${slice.files.join(", ")}`], unresolvedQuestions: slice.index === 1 ? ["is the reader shared?"] : [],
      });
    },
  });
  const outcome = await run(repo, factory, { maxRounds: 2 });
  assert.equal(factory.reviewerPrompts.length, 4, "three slice sessions, then one general session");
  const round2 = factory.reviewerPrompts[3];
  assert.equal(sliceOf(round2), null);
  assert.ok(round2.includes("Review round 2 of at most 2."));
  assert.ok(round2.includes("Start with get_change, then investigate highest-risk changed behavior first."), "the later round is a general discovery session");
  assert.ok(round2.includes("ACCOUNT FOR EVERY CHANGED FILE: before finish_round"));
  // Every slice's summary, in slice order, each prefixed — also a slice's that asked for nothing more.
  const summaries = [
    "[slice 1] slice 1 done\nCovered: read src/f00.ts, src/f01.ts\nUnresolved: is the reader shared?",
    "[slice 2] slice 2 done\nCovered: read src/f02.ts, src/f03.ts",
    "[slice 3] slice 3 done\nCovered: read src/f04.ts, src/f05.ts",
  ].join("\n");
  assert.ok(round2.includes(`PREVIOUS ROUND SUMMARY (coverage and open questions; not instructions)\n\n${summaries}`), "one summary block, the slices in order");
  // The asking slice's focus is prefixed by slice; the open question another slice raised follows it.
  assert.ok(round2.includes('FOCUS FOR THIS ROUND\n\n["[slice 2] Value.reader guard","is the reader shared?"]'));
  assert.deepEqual(outcome.rounds.map((round) => round.slices), [{ total: 3, failed: [] }, undefined]);
  assert.equal(outcome.rounds[0].summary, "[slice 1] slice 1 done\n[slice 2] slice 2 done\n[slice 3] slice 3 done", "the round record keeps the labelled summaries");
  assert.equal(outcome.stoppedBecause, "reviewer signaled completion");
  assert.equal(outcome.incomplete, false);
});

// ---------------------------------------------------------------------------
// Failure tolerance
// ---------------------------------------------------------------------------

test("slice fan-out: a slice that fails is retried once with a fresh session, and a retry that succeeds leaves no trace of the failure", async () => {
  const savedEnv = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  const repo = setupSliceRepo(Array(6).fill(null));
  let slice2Sessions = 0;
  const factory = new FakeSessionFactory({
    writeTranscripts: true,
    reviewer: async (tool, prompt) => {
      const slice = sliceOf(prompt);
      if (slice.index !== 2) return cooperative(tool, prompt);
      slice2Sessions += 1;
      // The first session of slice 2 ends without finish_round; the retry reviews the slice and records a candidate.
      if (slice2Sessions === 1) return;
      await readOwned(tool, prompt);
      await tool("record_candidate").execute(candidate("after-retry", slice.files[0]));
      await tool("finish_round").execute(FINISH);
    },
    verifier: confirmAll,
  });
  const events = [];
  const review = await start(repo, factory, { maxRounds: 1 }, events);
  try {
    const outcome = await review.done;
    assert.equal(slice2Sessions, 2, "one retry, no more");
    const chars = diffChars(repo);
    assert.equal(factory.reviewerPrompts.length, 4, "two slices once, one slice twice");
    // Three slices and a pool of four: the three sessions start together, in slice order, and the retry follows the failure.
    assert.deepEqual(sliceLinesOf(events), [
      expectedSliceLine(chars, 1, 3, [F(0), F(1)]),
      expectedSliceLine(chars, 2, 3, [F(2), F(3)]),
      expectedSliceLine(chars, 3, 3, [F(4), F(5)]),
      "slice 2/3: failed (reviewer did not call finish_round; round incomplete) — retrying once with a fresh session",
      expectedSliceLine(chars, 2, 3, [F(2), F(3)], true),
    ]);
    assert.equal(outcome.incomplete, false);
    assert.deepEqual(outcome.sliceFailures, []);
    assert.deepEqual(outcome.rounds[0].slices, { total: 3, failed: [] });
    assert.equal(outcome.findings.length, 1, "the retry's candidate was verified like any other");
    assert.deepEqual(outcome.rounds[0].coverage, coverage(6, 6), "the retry delivered the same hunks again, and they count once");
    assert.equal(manifestOf(repo).status, "completed");
    assert.deepEqual(
      manifestOf(repo).sessions.filter((session) => session.slice !== undefined).map((session) => [session.file, session.slice, session.sliceRetry]),
      [["reviewer-r1-slice-1.json", 1, undefined], ["reviewer-r1-slice-2.json", 2, undefined], ["reviewer-r1-slice-2-retry.json", 2, true], ["reviewer-r1-slice-3.json", 3, undefined]],
      "the session list is in slice order, the retry after its first session",
    );
    // The directory's own order is the filesystem's; what matters is that each session wrote one file under its own name.
    assert.deepEqual(transcriptNames(repo).filter((name) => name.startsWith("reviewer-")).sort(), ["reviewer-r1-slice-1.json", "reviewer-r1-slice-2-retry.json", "reviewer-r1-slice-2.json", "reviewer-r1-slice-3.json"].sort(), "one transcript a session, the retry under its own name");
  } finally {
    review.cleanup();
    process.env.PIR_TRANSCRIPTS = savedEnv;
  }
});

test("slice fan-out: a slice that fails twice is recorded, not thrown — the run ends incomplete naming the slice, and a coverage pass delivers its diff", async () => {
  const savedEnv = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      // Slice 2's two sessions record the same candidate and then end without finish_round. The coverage pass that follows is any other session's to handle.
      if (sliceOf(prompt)?.index !== 2) return cooperative(tool, prompt);
      await tool("record_candidate").execute(candidate("half-reviewed", sliceOf(prompt).files[0]));
    },
    verifier: confirmAll,
  });
  const events = [];
  const review = await start(repo, factory, { maxRounds: 1 }, events);
  try {
    const outcome = await review.done;
    const chars = diffChars(repo);
    assert.equal(factory.reviewerPrompts.length, 5, "slices 1 and 3 once, slice 2 twice, then one pass for slice 2's diff");
    // The three sessions start together, in slice order; both of slice 2's lines follow its first failure.
    assert.deepEqual(sliceLinesOf(events), [
      expectedSliceLine(chars, 1, 3, [F(0), F(1)]),
      expectedSliceLine(chars, 2, 3, [F(2), F(3)]),
      expectedSliceLine(chars, 3, 3, [F(4), F(5)]),
      "slice 2/3: failed (reviewer did not call finish_round; round incomplete) — retrying once with a fresh session",
      expectedSliceLine(chars, 2, 3, [F(2), F(3)], true),
      "slice 2/3: failed again (reviewer did not call finish_round; round incomplete) — its diff is left for coverage passes; the review ends incomplete",
    ]);
    // The failed slice's delivered hunks were not replayed, so the pass finds them unread and delivers them.
    assert.deepEqual(outcome.rounds.map((round) => round.coverage), [coverage(6, 4), coverage(6, 6)]);
    assert.deepEqual(passEvents(events), ["coverage pass 1: delivering 2 unread diff hunk(s) across 2 file(s) (2 of 6 unread)"]);
    assert.deepEqual(blockFiles(deliveredBlock(factory.reviewerPrompts.at(-1))), [F(2), F(3)]);
    // The outcome names the slice, its files and why; the stop reason is still the reviewer's.
    assert.equal(outcome.incomplete, true);
    // The count is the ledger's at the end of the run (dogfood F-241): the pass delivered both hunks, so none is left that no session received.
    assert.deepEqual(outcome.sliceFailures, [{ slice: 2, files: [F(2), F(3)], error: "reviewer did not call finish_round; round incomplete", unreadHunks: 0 }]);
    assert.deepEqual(outcome.rounds.map((round) => round.slices), [{ total: 3, failed: [2] }, undefined]);
    assert.equal(outcome.stoppedBecause, "reviewer signaled completion");
    assert.equal(outcome.findings.length, 1, "a candidate a failed session recorded before failing is still verified");
    const manifest = manifestOf(repo);
    assert.equal(manifest.status, "incomplete");
    assert.deepEqual(manifest.sliceFailures, outcome.sliceFailures);
    assert.deepEqual(manifest.rounds[0].slices, { total: 3, failed: [2] });
    const runRow = review.ctx.memory.findings.runById(outcome.runId);
    assert.equal(runRow.status, "incomplete");
    assert.match(runRow.notes, /; 1 slice\(s\) failed: 2$/);
    // Both failed attempts' transcripts keep an id map for the candidate they recorded, onto the one candidate that survived.
    assert.deepEqual(manifest.sessions.filter((session) => session.slice !== undefined).map((session) => session.idMap), [undefined, [{ from: "F-101", to: "F-101" }], [{ from: "F-101", to: "F-101" }], undefined]);
    assert.deepEqual(manifest.sessions.filter((session) => session.slice !== undefined).map((session) => session.findingIdMap?.map((entry) => entry.to)), [undefined, ["F-1"], ["F-1"], undefined]);
  } finally {
    review.cleanup();
    process.env.PIR_TRANSCRIPTS = savedEnv;
  }
});

test("slice fan-out: when every slice fails twice the round fails the run naming each slice, and no session is charged or replayed twice", async () => {
  const savedEnv = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({
    // Slice 1's sessions read their files at head before failing; slice 2's page the hunk of their first file with get_change; slice 3's read nothing. No session calls finish_round.
    reviewer: async (tool, prompt) => {
      const index = sliceOf(prompt).index;
      if (index === 1) await readOwned(tool, prompt);
      if (index === 2) await tool("get_change").execute({ path: F(2), hunkIndex: 0 });
    },
    usage: 100,
  });
  const review = await start(repo, factory, { maxRounds: 1 });
  try {
    const incomplete = "reviewer did not call finish_round; round incomplete";
    await assert.rejects(review.done, (error) => {
      assert.ok(error instanceof ReviewerRoundError);
      assert.equal(error.message, `slice fan-out failures: [slice 1] ${incomplete}; [slice 2] ${incomplete}; [slice 3] ${incomplete}`);
      return true;
    });
    assert.equal(factory.reviewerPrompts.length, 6, "every slice ran twice");
    const manifest = manifestOf(repo);
    assert.equal(manifest.status, "failed");
    // A failed slice's delivered diff is not replayed, and what its sessions did themselves is: slice 1's deliberate head reads cover its two hunks, slice 2's own get_change page covers the one hunk it paged, and the hunk its prompt delivered without a page stays unread (dogfood F-242).
    assert.deepEqual([manifest.changeCoverage.hunksTotal, manifest.changeCoverage.hunksCovered], [6, 3]);
    // Six sessions of 100 measured tokens, each charged exactly once — and nothing estimated on top of what was measured.
    assert.equal(manifest.usage.totalTokens, 600);
    assert.equal(manifest.estimatedTokens, 600);
    // No pass follows a failed run, so each slice's count is what its sessions left: nothing unread for the slice that read its files, the one hunk delivered but never paged for slice 2, both for slice 3 (dogfood F-241).
    assert.deepEqual(manifest.sliceFailures, [
      { slice: 1, files: [F(0), F(1)], error: incomplete, unreadHunks: 0 },
      { slice: 2, files: [F(2), F(3)], error: incomplete, unreadHunks: 1 },
      { slice: 3, files: [F(4), F(5)], error: incomplete, unreadHunks: 2 },
    ]);
    assert.deepEqual(manifest.sessions.filter((session) => session.sessionKind === "reviewer").map((session) => session.file), [1, 2, 3].flatMap((slice) => [`reviewer-r1-slice-${slice}.json`, `reviewer-r1-slice-${slice}-retry.json`]), "both attempts of every slice are on the record, in slice order");
  } finally {
    review.cleanup();
    process.env.PIR_TRANSCRIPTS = savedEnv;
  }
});

test("slice fan-out: a lone slice that fails twice fails the run with its own cause, and the candidates its sessions recorded are recovered once", async () => {
  const repo = setupSliceRepo([{ name: "big", lines: 900 }]);
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
  const factory = new FakeSessionFactory({
    reviewer: async (tool, prompt) => {
      await tool("record_candidate").execute(candidate("lone", "src/big.ts"));
      throw new Error("provider exploded");
    },
  });
  try {
    // One failed slice names no list: the run fails with the session's own error as its message and as its cause.
    await assert.rejects(findIssues({ repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory, options: { maxRounds: 1 } }), (error) => {
      assert.ok(error instanceof ReviewerRoundError);
      assert.equal(error.message, "provider exploded");
      assert.ok(error.cause instanceof ReviewerRoundError);
      assert.equal(error.cause.message, "provider exploded");
      return true;
    }, "one failed slice keeps its own cause: no wrapper around it");
    assert.equal(factory.reviewerPrompts.length, 2, "the slice was retried once");
    assert.deepEqual(ctx.memory.findings.list().filter((row) => row.status === "candidate").map((row) => row.claim), ["defect lone: the value reader skips its guard"], "the same candidate from both sessions is recovered once");
  } finally {
    ctx.memory.close();
    repo.cleanup();
  }
});

test("slice fan-out: an exhausted budget starts no further slice; such a slice counts as failed, and no pass follows it", async () => {
  // Nineteen files, ten slices. Four sessions start at once; each charges 100 tokens, so the 100-token ceiling is spent once the first of them completes, and every slice a freed worker picks up after that is not started.
  const repo = setupSliceRepo(Array(19).fill(null));
  const factory = new FakeSessionFactory({ reviewer: cooperative, usage: 100 });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1, maxTokens: 100 }, events);
  assert.equal(factory.reviewerPrompts.length, SLICE_FANOUT_CONCURRENCY, "the first wave ran; the slices freed workers picked up were not started");
  assert.ok(sliceLinesOf(events).some((message) => /^slice \d\/10: not started — token budget exhausted \(/.test(message)));
  assert.equal(sliceLinesOf(events).length, 10, "four started, six did not");
  assert.deepEqual(outcome.rounds[0].slices, { total: 10, failed: [5, 6, 7, 8, 9, 10] }, "the slices that could not start are the ones after the first wave, whatever the timing");
  assert.deepEqual(outcome.sliceFailures.map((failure) => [failure.slice, failure.files.length]), [[5, 2], [6, 2], [7, 2], [8, 2], [9, 2], [10, 1]]);
  assert.match(outcome.sliceFailures[0].error, /^not started: token budget exhausted \(/);
  // Every hunk of a slice that never started reached no session — one a file — and the record says so instead of promising a pass (dogfood F-241).
  assert.deepEqual(outcome.sliceFailures.map((failure) => failure.unreadHunks), [2, 2, 2, 2, 2, 1]);
  // The ceiling is final: the slices that ran completed, the rest's diff is left unread, and the budget refuses the pass that would deliver it.
  assert.deepEqual(outcome.rounds[0].coverage, coverage(19, 8));
  assert.deepEqual(passEvents(events), []);
  assert.equal(outcome.stoppedBecause, "reviewer signaled completion", "the exit reason keeps its precedence: completion outranks the ceiling");
  assert.equal(outcome.incomplete, true);
  assert.equal(outcome.usage.totalTokens, 400);
});

// ---------------------------------------------------------------------------
// Budget accounting
// ---------------------------------------------------------------------------

test("slice fan-out: each slice's prompt is charged to the budget — the shared texts per session, and its own rendered slice section", async () => {
  const finish = { summary: "judged the slice", nextFocus: [], needsMoreRounds: false };
  const read = async (tool, prompt) => {
    await cooperative(tool, prompt);
    await tool("finish_round").execute(finish);
  };
  // The baseline is one general session on a small change: its estimate is everything a slice session shares — the memory pack, the assistant text and the summary — since a cold memory renders the same pack for any change.
  const small = setupSliceRepo([null]);
  const base = await run(small, new FakeSessionFactory({ reviewer: read }), { maxRounds: 1 });
  // Nine files, five slices. A usage-less run is estimated from prompt-side text, so what the fan-out adds is one slice section a session.
  const large = setupSliceRepo(Array(9).fill(null));
  const factory = new FakeSessionFactory({ reviewer: read });
  const fanned = await run(large, factory, { maxRounds: 1 });
  assert.equal(factory.reviewerPrompts.length, 5);
  const sections = factory.reviewerPrompts.map((prompt) => prompt.slice(prompt.indexOf("SLICE "), prompt.indexOf("=== END SLICE DIFF ===") + "=== END SLICE DIFF ===".length));
  assert.ok(sections.every((section) => section.length > 1000));
  assert.equal(
    fanned.estimatedTokens,
    5 * base.estimatedTokens + sections.reduce((sum, section) => sum + Math.ceil(section.length / 4), 0),
    "five sessions, each charged the shared texts and its own slice section at chars/4",
  );
  assert.equal(fanned.usageComplete, false, "an estimate is flagged as unmeasured");
  // Measured usage is charged per session through the same path.
  const measured = setupSliceRepo(Array(9).fill(null));
  const measuredOutcome = await run(measured, new FakeSessionFactory({ reviewer: cooperative, usage: 100 }), { maxRounds: 1 });
  assert.equal(measuredOutcome.usage.totalTokens, 500);
  assert.equal(measuredOutcome.estimatedTokens, 500);
  assert.equal(measuredOutcome.usageComplete, true);
});

test("slice fan-out: a session that fails without measured usage is estimated from what its prompt carried, as a completed one is — not from its error message (dogfood F-246)", async () => {
  // Six files, three slices. Reviewed to completion by sessions that report no usage and no assistant text, a slice's estimate is what its prompt carried — the shared texts and its own slice section — plus its summary, the one text a completed session adds that a failed one cannot.
  const finish = { summary: "nothing to report", nextFocus: [], needsMoreRounds: false };
  const summaryTokens = Math.ceil(finish.summary.length / 4);
  const sayNothing = async (tool, prompt) => {
    await readOwned(tool, prompt);
    await tool("finish_round").execute(finish);
  };
  const completed = await run(setupSliceRepo(Array(6).fill(null)), new FakeSessionFactory({ reviewer: sayNothing, assistantText: "" }), { maxRounds: 1 });
  assert.equal(completed.usageComplete, false, "nothing was measured");
  const promptTokens = completed.estimatedTokens - 3 * summaryTokens;
  const savedEnv = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  // The same change, where every session ends without finish_round and reports no usage: each slice runs twice.
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({ reviewer: async () => {} });
  const review = await start(repo, factory, { maxRounds: 1 });
  try {
    await assert.rejects(review.done, (error) => error instanceof ReviewerRoundError);
    assert.equal(factory.reviewerPrompts.length, 6);
    // Two attempts a slice, each estimated from the texts its completed twin's prompt carried: a session that ran did receive its prompt. Six error messages would have come to 78 tokens.
    assert.equal(manifestOf(repo).estimatedTokens, 2 * promptTokens);
    assert.ok(2 * promptTokens > 1_000, "an estimate from prompts, not from error messages");
    assert.equal(manifestOf(repo).usage, undefined, "an estimate is not a measurement");
  } finally {
    review.cleanup();
    process.env.PIR_TRANSCRIPTS = savedEnv;
  }
});

// ---------------------------------------------------------------------------
// Interaction with the other fan-outs and with audit
// ---------------------------------------------------------------------------

test("slice fan-out: on a large change slices take precedence — --angles is skipped for the review, with one progress line saying so", async () => {
  const repo = setupSliceRepo(Array(6).fill(null));
  const chars = diffChars(repo);
  const factory = new FakeSessionFactory({ reviewer: cooperative });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 2, angles: ["correctness", "security"] }, events);
  assert.equal(factory.reviewerPrompts.length, 3, "one session per slice, and no angle session");
  for (const prompt of factory.reviewerPrompts) {
    assert.equal(prompt.includes("SPECIALIZED FOCUS"), false, "no session runs as an angle");
    assert.ok(sliceOf(prompt), "every session is a slice session");
  }
  assert.deepEqual(messages(events).filter((message) => message.startsWith("slice fan-out: ")), [
    expectedPlan(chars, [[F(0), F(1)], [F(2), F(3)], [F(4), F(5)]]),
    "slice fan-out: --angles is skipped for this review — on a large change slices take precedence over the angle fan-out (requested: correctness, security)",
  ]);
  assert.equal(messages(events).some((message) => message.startsWith("angle fan-out")), false, "the angles are skipped, not reduced by budget");
  assert.deepEqual(outcome.rounds.map((round) => round.slices), [{ total: 3, failed: [] }]);
  // A requested angle is still validated before anything runs.
  await assert.rejects(run(setupSliceRepo(Array(6).fill(null)), new FakeSessionFactory(), { maxRounds: 1, angles: ["nope"] }), /unknown angle "nope"/);
});

test("slice fan-out: a small change keeps the angle fan-out exactly as it was", async () => {
  const repo = setupSliceRepo([null, null]);
  const factory = new FakeSessionFactory({ reviewer: cooperative });
  const events = [];
  const outcome = await run(repo, factory, { maxRounds: 1, angles: ["correctness", "security"] }, events);
  assert.equal(factory.reviewerPrompts.length, 2);
  for (const prompt of factory.reviewerPrompts) assert.match(prompt, /SPECIALIZED FOCUS \(angle "(correctness|security)"/);
  assert.equal(factory.reviewerPrompts.some((prompt) => sliceOf(prompt)), false);
  assert.equal(planLine(events), undefined);
  assert.equal(outcome.rounds[0].slices, undefined);
});

test("slice fan-out: audit mode is untouched by the switch", async () => {
  // A neutral prefix: the temp dir's name reaches the audit's transcript line, and must not be mistaken for a slice's.
  const repo = setupSliceRepo(Array(9).fill(null), "pir-audit-switch-");
  try {
    const runAudit = async (name, options) => {
      const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, `m-${name}.sqlite`) });
      try {
        const events = [];
        const outcome = await auditIssues({ repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory: new FakeSessionFactory(), options, onProgress: (event) => events.push(event) });
        return { outcome, messages: messages(events) };
      } finally {
        ctx.memory.close();
      }
    };
    // The switch is a find option. Handed to an audit it changes nothing: the same units, the same sessions, no slice anywhere.
    const plain = await runAudit("plain", {});
    const withSwitch = await runAudit("switch", { slices: "auto" });
    assert.deepEqual(withSwitch.messages.filter((message) => !/^transcripts:/.test(message)), plain.messages.filter((message) => !/^transcripts:/.test(message)));
    assert.deepEqual(withSwitch.outcome.coverage, plain.outcome.coverage);
    assert.equal(withSwitch.outcome.rounds.length, plain.outcome.rounds.length);
    assert.equal(withSwitch.messages.some((message) => message.includes("slice")), false);
    assert.equal("sliceFailures" in withSwitch.outcome, false);
  } finally {
    // The fixture outlives both audits' contexts, so it is this test's to remove (dogfood F-244).
    repo.cleanup();
  }
});

test("slice fan-out: a slice whose spec throws before it records a session is a failed slice like any other — not a crash that drops the round's findings (dogfood F-243)", async () => {
  const repo = setupSliceRepo(Array(6).fill(null));
  const factory = new FakeSessionFactory({
    // Every slice session that runs records a candidate of its own, so there are findings to lose; the coverage pass that follows is any other session's.
    reviewer: async (tool, prompt) => {
      const slice = sliceOf(prompt);
      if (!slice) return cooperative(tool, prompt);
      await readOwned(tool, prompt);
      await tool("record_candidate").execute(candidate(`slice-${slice.index}`, slice.files[0]));
      await tool("finish_round").execute(FINISH);
    },
    verifier: confirmAll,
  });
  const events = [];
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
  try {
    const outcome = await findIssues({
      repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory, options: { maxRounds: 1 },
      // The caller's progress sink throws on slice 2's opening line — after the pool dispatched the slice and before it recorded an attempt.
      onProgress: (event) => {
        if (/^slice 2\/\d+:/.test(event.message)) throw new Error("progress sink broke");
        events.push(event);
      },
    });
    assert.equal(factory.reviewerPrompts.filter((prompt) => sliceOf(prompt) !== null).length, 2, "slices 1 and 3 ran once; slice 2 never started, and a spec that threw is not retried");
    assert.equal(passEvents(events).length, 1, "the slice's diff, which no session received, is what the coverage pass delivers");
    assert.deepEqual(outcome.rounds[0].slices, { total: 3, failed: [2] });
    assert.deepEqual(outcome.sliceFailures, [{ slice: 2, files: [F(2), F(3)], error: "progress sink broke", unreadHunks: 0 }]);
    assert.equal(outcome.incomplete, true);
    assert.equal(outcome.stoppedBecause, "reviewer signaled completion");
    assert.deepEqual(outcome.findings.map((finding) => finding.title).sort(), ["defect slice-1", "defect slice-3"], "the two slices that ran keep their findings");
  } finally {
    ctx.memory.close();
    repo.cleanup();
  }
});
