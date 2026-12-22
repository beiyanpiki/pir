import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTempGitRepo, readWholeDiff, submitVerdictWithEvidence } from "../fixtures/helpers.js";
import { executePirCommand, pinRefsToShas, UsageError } from "../../dist/cli/executor.js";
import { createAppContext } from "../../dist/app/context.js";
import { stripClientFlags } from "../../dist/cli/remote.js";
import { renderFindResultText } from "../../dist/app/output.js";
import { resumeHint } from "../../dist/app/find.js";

/**
 * `pir find --resume <id|latest>` (ADR 0029 Part I) at its real surface: the
 * CLI flag, what it refuses before a run is touched, the command an
 * incomplete result prints, and the JSON a consumer reads a resumed run from.
 */

const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };

// A fresh run's limits are the flags' defaults whatever the shell running the suite exports: a `PIR_VERIFY_CONCURRENCY`
// or `PIR_MIN_CONFIDENCE` in it would fail the assertions on those defaults for reasons of their own (dogfood F-431).
// The tests that need a variable set it themselves, and put the shell back.
for (const name of ["PIR_VERIFY_CONCURRENCY", "PIR_MIN_CONFIDENCE", "PIR_VERIFIER_MODEL"]) delete process.env[name];

function seed() {
  const repo = createTempGitRepo("pir-resume-cli-");
  repo.write("src/counter.ts", "export const next = (n: number) => n + 1;\n");
  repo.commit("baseline");
  repo.write("src/counter.ts", "export const next = (n: number) => n + 2;\n");
  repo.commit("change");
  return repo;
}

/**
 * A scripted run. `discover` is the segment that starts the run: its reviewer
 * records three candidates and asks for another round. A resumed segment's
 * reviewer only finishes — what there was to find was found before.
 */
function scripted(discover) {
  const sessions = [];
  return {
    sessions,
    async createSession(config) {
      sessions.push(config.systemRole);
      return {
        async prompt() {
          const tool = (name) => {
            const found = config.tools.find((entry) => entry.name === name);
            assert.ok(found, `scripted session exposes ${name}`);
            return found;
          };
          if (config.systemRole === "code reviewer") {
            await readWholeDiff(tool);
            if (discover) {
              for (let i = 0; i < 3; i++) {
                await tool("record_candidate").execute({
                  title: `Defect ${i}`, claim: `Independent failure ${i}`, trigger: `input path ${i}`,
                  category: "correctness", severity: "P1",
                  anchors: [{ path: "src/counter.ts", startLine: 1 }],
                  evidence: [{ kind: "code", path: "src/counter.ts", startLine: 1, excerpt: "n + 2" }],
                });
              }
              await tool("finish_round").execute({ summary: "Inspected counter changes", nextFocus: ["the counter's callers"], needsMoreRounds: true });
              return;
            }
            await tool("finish_round").execute({ summary: "Inspected counter changes", nextFocus: [], needsMoreRounds: false });
            return;
          }
          await submitVerdictWithEvidence(tool, { verdict: "rejected", rationale: "The caller rules this input out" }, "src/counter.ts");
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        getUsage: () => ({ ...USAGE }),
        dispose() {},
      };
    },
  };
}

async function run(repo, argv, factory) {
  return executePirCommand([...argv, "--cwd", repo.dir, "--no-sync-index"], { dbPath: path.join(repo.dir, "memory.sqlite"), factory });
}

test("find --resume: an incomplete result prints the command that continues it, and the command continues the same run", async () => {
  const repo = seed();
  try {
    const first = await run(repo, ["find", "--max-rounds", "1"], scripted(true));
    assert.equal(first.code, 0, "no --fail-on: an incomplete review is reported, not failed");
    const runId = /run id: ([0-9a-f-]{36})/.exec(first.output)[1];
    assert.match(first.output, /stopped: max rounds reached \(1\)/);
    assert.match(first.output, /review incomplete: remaining work or verification errors; this is not a clean review\nresume: pir find --resume [0-9a-f-]{36} --max-rounds 3\n/, "the line that says how to go on sits right under the incomplete verdict");

    // What cannot shape a resumed run is a usage error, and nothing of the run is touched.
    const usage = (argv, pattern) => assert.rejects(run(repo, argv, scripted(false)), (error) => error instanceof UsageError && pattern.test(error.message));
    await usage(["find", "--resume-force"], /needs --resume/);
    await usage(["find", "--preview", "--resume", "latest"], /find --preview previews the file selection only; --resume shapes a real run/);
    await usage(["find", "--uncommitted", "--resume", "latest"], /--resume continues the run's own range, and --uncommitted starts a review of the working tree — remove one/);
    // A resume's other flag is refused here too, before any snapshot is written (dogfood F-347).
    await usage(["find", "--uncommitted", "--resume-force"], /--resume continues the run's own range, and --uncommitted starts a review of the working tree — remove one/);
    await usage(["find", "--resume", "latest", "--angles", "security"], /--resume continues a run with the options it started with, and --angles and --slices are among them — remove them/);
    await usage(["find", "--resume", "latest", "--slices", "off"], /--angles and --slices are among them — remove them/);
    // An audit resume is its own mode (ADR 0029 Part II): a project with no audit run that stopped with work left names none.
    await usage(["audit", "--resume", "latest"], /no audit can be resumed in this project/);
    await usage(["summarize", "--resume", "latest"], /--resume shapes a find\/audit run; summarize runs one session with no such knobs/);
    await usage(["find", "--resume", "nope"], /unknown run: nope is not a run of this project/);
    await usage(["find", "--resume", "latest", "--max-rounds", "1"], /has already run 1 round\(s\), and rounds are cumulative across a resume: --max-rounds must be above 1 \(try --max-rounds 3\)/);
    await assert.rejects(executePirCommand(["find", "--cwd", repo.dir, "--resume"], { dbPath: path.join(repo.dir, "memory.sqlite") }), /missing value for --resume/);

    // Raised: `latest` names the run, and the same run goes on to completion.
    const second = await run(repo, ["find", "--resume", "latest", "--max-rounds", "3"], scripted(false));
    assert.equal(second.code, 0);
    // Round 2 is the discovery the first reviewer asked for; it asks for nothing more, so the run completes there.
    assert.match(second.output, /round 1: 3 new candidates, 0 confirmed, 3 rejected, 0 uncertain\nround 2: 0 new candidates, 0 confirmed, 0 rejected, 0 uncertain\nstopped: reviewer signaled completion\n/);
    assert.doesNotMatch(second.output, /resume: |review incomplete/, "nothing is left to continue, so nothing suggests it");
    assert.match(second.output, new RegExp(`run id: ${runId} \\(continued with --resume; the rounds and usage above are the whole run\\)`));

    // A completed run cannot be continued, with or without force.
    await usage(["find", "--resume", runId], /is complete: there is nothing to continue, and its findings stand as they are/);
    await usage(["find", "--resume", runId, "--resume-force", "--max-rounds", "9"], /is complete: there is nothing to continue/);
    await usage(["find", "--resume", "latest"], /no change review can be resumed in this project/);
  } finally { repo.cleanup(); }
});

test("find --resume: ambient PIR_VERIFY_CONCURRENCY and PIR_MIN_CONFIDENCE are no request either — the run keeps its limits unless a flag raises them (dogfood F-380)", async () => {
  const repo = seed();
  const saved = { concurrency: process.env.PIR_VERIFY_CONCURRENCY, confidence: process.env.PIR_MIN_CONFIDENCE };
  try {
    const first = JSON.parse((await run(repo, ["find", "--json", "--max-rounds", "1"], scripted(true))).output);
    assert.equal(first.data.run.limits.verifyConcurrency, 1);
    assert.equal(first.data.run.limits.minConfidence, 0);

    // The resuming shell exports other values — one of them not even a number. None of it reaches the run.
    process.env.PIR_VERIFY_CONCURRENCY = "not-a-number";
    process.env.PIR_MIN_CONFIDENCE = "0.9";
    const second = JSON.parse((await run(repo, ["find", "--json", "--resume", first.data.run.id, "--max-rounds", "3"], scripted(false))).output);
    assert.equal(second.data.run.resumed, true, second.output);
    assert.equal(second.data.run.limits.verifyConcurrency, 1, "the run's own verifier concurrency is inherited");
    assert.equal(second.data.run.limits.minConfidence, 0, "as is its own confidence threshold");

    // A flag is what raises a limit. (The shell is clean again for the new run: a value that is not a number is a usage error where it is read.)
    delete process.env.PIR_VERIFY_CONCURRENCY;
    delete process.env.PIR_MIN_CONFIDENCE;
    const third = JSON.parse((await run(repo, ["find", "--json", "--max-rounds", "1"], scripted(true))).output);
    const fourth = JSON.parse((await run(repo, ["find", "--json", "--resume", third.data.run.id, "--max-rounds", "3", "--verify-concurrency", "4", "--min-confidence", "0.5"], scripted(false))).output);
    assert.equal(fourth.data.run.limits.verifyConcurrency, 4);
    assert.equal(fourth.data.run.limits.minConfidence, 0.5);
  } finally {
    for (const [name, value] of [["PIR_VERIFY_CONCURRENCY", saved.concurrency], ["PIR_MIN_CONFIDENCE", saved.confidence]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    repo.cleanup();
  }
});

test("find --resume --json: the envelope says the run was continued and carries the whole run", async () => {
  const repo = seed();
  try {
    const first = JSON.parse((await run(repo, ["find", "--json", "--fail-on", "P2", "--max-rounds", "1"], scripted(true))).output);
    assert.equal(first.data.incomplete, true);
    assert.equal(first.data.stoppedBecause, "max rounds reached (1)");
    assert.equal(first.data.run.resumed, false);
    assert.equal(first.data.run.rounds.length, 1);
    assert.deepEqual(first.data.run.limits, { maxRounds: 1, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 });
    assert.equal(first.data.resume, `pir find --resume ${first.data.run.id} --max-rounds 3`);
    assert.equal(first.data.usage.totalTokens, 4 * USAGE.totalTokens, "one reviewer and three verifiers");

    const second = JSON.parse((await run(repo, ["find", "--json", "--resume", first.data.run.id, "--max-rounds", "3", "--max-findings", "unlimited"], scripted(false))).output);
    assert.equal(second.data.run.id, first.data.run.id, "one run, one id");
    assert.equal(second.data.run.resumed, true);
    assert.equal(second.data.incomplete, false);
    assert.deepEqual(second.data.run.rounds.map((round) => round.round), [1, 2], "the first segment's round and the resumed segment's, as one run");
    assert.equal(second.data.run.limits.maxRounds, 3, "raised");
    assert.equal(second.data.run.limits.maxFindings, null, "raised to unlimited: what the resumed segment ran under is reported");
    assert.equal(second.data.resume, null);
    assert.equal(second.data.usage.totalTokens, 5 * USAGE.totalTokens, "every segment's sessions, together");
    assert.equal(second.data.findings.length, 3, "every finding of the run, each written once");
  } finally { repo.cleanup(); }
});

test("find --resume: an ambient PIR_VERIFIER_MODEL is no request for another verifier model — only --verify-model asks, and another one is refused (dogfood F-363)", async () => {
  const repo = seed();
  const saved = process.env.PIR_VERIFIER_MODEL;
  try {
    // The run starts under a verifier model of its own.
    const first = await run(repo, ["find", "--max-rounds", "1", "--verify-model", "run/verifier"], scripted(true));
    const runId = /run id: ([0-9a-f-]{36})/.exec(first.output)[1];

    // The resume runs from a shell that exports another one. The flag is what asks for a model — as `--model` is for the reviewer's, beside PIR_MODEL — so the run keeps its own.
    process.env.PIR_VERIFIER_MODEL = "ambient/verifier";
    const asking = scripted(false);
    await assert.rejects(run(repo, ["find", "--resume", runId, "--verify-model", "ambient/verifier"], asking), (error) => error instanceof UsageError && /verifierModel differs from the run's: run [0-9a-f-]{36} ran with run\/verifier, the request asks for ambient\/verifier/.test(error.message));
    assert.equal(asking.sessions.length, 0, "refused before any session");
    const after = JSON.parse((await run(repo, ["find", "--json", "--resume", runId, "--max-rounds", "3"], scripted(false))).output);
    assert.equal(after.data.run.id, runId, "the run continues");
    assert.equal(after.data.run.resumed, true);
    assert.equal(after.data.incomplete, false, JSON.stringify(after.data.run));
    // What the resumed segment ran under is what it recorded of itself: the checkpoint's identity is the resumed segment's own capture.
    const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "memory.sqlite") });
    try {
      assert.equal(ctx.memory.checkpoints.load(runId).checkpoint.identity.verifierModel, "run/verifier", "the resumed segment ran under the run's own verifier model, not the shell's");
    } finally { ctx.memory.close(); }
  } finally {
    if (saved === undefined) delete process.env.PIR_VERIFIER_MODEL; else process.env.PIR_VERIFIER_MODEL = saved;
    repo.cleanup();
  }
});

test("find --resume: remotely, the flags travel as sent and name no range of their own", () => {
  assert.deepEqual(stripClientFlags(["find", "--resume", "abc", "--resume-force", "--max-rounds", "18", "--server", "https://pir.example", "--local"]), ["find", "--resume", "abc", "--resume-force", "--max-rounds", "18"]);
  // The client pins only the range flags it was given: a resume that names none arrives naming none, and the server's run supplies its own.
  assert.deepEqual(pinRefsToShas(["find", "--resume", "abc"], { base: "b1", head: "h1" }), ["find", "--resume", "abc"]);
  assert.deepEqual(pinRefsToShas(["find", "--resume", "abc", "--head", "main"], { base: "b1", head: "h1" }), ["find", "--resume", "abc", "--head", "h1"]);
});

test("the text report and the resume hint name only the limit that stopped the run", () => {
  const base = { degraded: false, rounds: [{ round: 12, fresh: 0, confirmed: 0, rejected: 0, uncertain: 0 }], findings: [], stoppedBecause: "max rounds reached (12)", incomplete: true, pendingCandidates: 4 };
  const text = renderFindResultText({ ...base, runId: "run-1", resume: "pir find --resume run-1 --max-rounds 18" });
  assert.match(text, /review incomplete: remaining work or verification errors; this is not a clean review\nresume: pir find --resume run-1 --max-rounds 18\n/);
  assert.match(text, /\nrun id: run-1\n/);
  const resumed = renderFindResultText({ ...base, stoppedBecause: "reviewer signaled completion", incomplete: false, pendingCandidates: 0, runId: "run-1", resumed: true });
  assert.match(resumed, /\nrun id: run-1 \(continued with --resume; the rounds and usage above are the whole run\)\n/);
  assert.doesNotMatch(resumed, /resume: /);

  const outcome = (over = {}) => ({ runId: "run-1", incomplete: true, resumable: true, stoppedBecause: "max rounds reached (12)", rounds: new Array(12).fill({}), limits: { maxRounds: 12, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 }, estimatedTokens: 85_000_000, usageComplete: true, findings: [], ...over });
  assert.equal(resumeHint(outcome()), "pir find --resume run-1 --max-rounds 18");
  // At its round cap, a run needs the rounds whatever stopped it: the loop would refuse it there the moment the other ceiling is raised (dogfood F-301).
  assert.equal(resumeHint(outcome({ stoppedBecause: "token budget exhausted (100000000 tokens)", limits: { ...outcome().limits, maxTokens: 100_000_000 } })), "pir find --resume run-1 --max-rounds 18 --max-tokens 150000000");
  assert.equal(resumeHint(outcome({ stoppedBecause: "max findings reached (10)" })), "pir find --resume run-1 --max-rounds 18 --max-findings 20");
  // Rounds left: only the ceiling that stopped it.
  assert.equal(resumeHint(outcome({ stoppedBecause: "token budget exhausted (100000000 tokens)", rounds: new Array(3).fill({}), limits: { ...outcome().limits, maxTokens: 100_000_000 } })), "pir find --resume run-1 --max-tokens 150000000");
  assert.equal(resumeHint(outcome({ stoppedBecause: "max findings reached (10)", rounds: new Array(3).fill({}) })), "pir find --resume run-1 --max-findings 20");
  assert.equal(resumeHint(outcome({ stoppedBecause: "converged: no new information in the last rounds", rounds: new Array(5).fill({}) })), "pir find --resume run-1", "nothing to raise, so nothing is raised");
  // At its round cap, a run needs the rounds whatever else stopped it: the loop would refuse it there first.
  assert.equal(resumeHint(outcome({ stoppedBecause: "converged: no new information in the last rounds" })), "pir find --resume run-1 --max-rounds 18");
  assert.equal(resumeHint(outcome({ incomplete: false, resumable: false, stoppedBecause: "reviewer signaled completion" })), null);
  // Complete, with diff no session read: the command is printed all the same — it continues the run to read it (dogfood F-299).
  assert.equal(resumeHint(outcome({ incomplete: false, stoppedBecause: "reviewer signaled completion", rounds: new Array(12).fill({}), limits: { ...outcome().limits, maxTokens: 85_000_000 } })), "pir find --resume run-1 --max-tokens 127500000");
  assert.equal(resumeHint(outcome({ resumable: false, stoppedBecause: "reviewer signaled completion" })), null, "a run whose reviewer finished with an empty queue is not continued by raising anything");
  // The findings cap is checked before completion: a capped run whose queue drained and whose reviewer had signaled completion has nothing a resume picks up, however it is incomplete.
  assert.equal(resumeHint(outcome({ resumable: false, stoppedBecause: "max findings reached (10)" })), null, "no command is printed for a run the preflight would refuse (dogfood F-269)");
});

/** Split a command line the way a POSIX shell reads it: whitespace outside single quotes separates words, and `'\''` is an embedded quote. */
function shellWords(line) {
  const words = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char === "'") quoted = false;
      else if (char === "\\" && line[i + 1] === "'") current += line[++i];
      else current += char;
    } else if (char === "'") quoted = true;
    else if (char === "\\") current += line[++i];
    else if (/\s/.test(char)) {
      if (current !== "") words.push(current);
      current = "";
    } else current += char;
  }
  if (current !== "") words.push(current);
  return words;
}

test("find --resume: the printed command repeats a --background the run started with, and continues the run as printed (dogfood F-274)", async () => {
  const repo = seed();
  const background = "The checkout is 'being' migrated";
  try {
    const first = await run(repo, ["find", "--max-rounds", "1", "--background", background], scripted(true));
    assert.equal(first.code, 0);
    const printed = /^resume: (.+)$/m.exec(first.output)[1];
    const runId = /run id: ([0-9a-f-]{36})/.exec(first.output)[1];
    assert.equal(printed, `pir find --resume ${runId} --max-rounds 3 --background 'The checkout is '\\''being'\\'' migrated'`, "the checkpoint keeps the background as a hash, so the command carries the text again, quoted for a shell");

    // Without it the resume is refused — the run cannot inherit what was never kept.
    await assert.rejects(run(repo, ["find", "--resume", "latest", "--max-rounds", "3"], scripted(false)), (error) => error instanceof UsageError && /user background: the run started with one/.test(error.message));

    // As printed, it continues the same run.
    const [program, ...argv] = shellWords(printed);
    assert.equal(program, "pir");
    const second = await run(repo, argv, scripted(false));
    assert.equal(second.code, 0);
    assert.match(second.output, /stopped: reviewer signaled completion/);
    assert.match(second.output, new RegExp(`run id: ${runId} \\(continued with --resume`));
  } finally { repo.cleanup(); }
});

test("find --resume: a forwarded invocation refuses --uncommitted before the bundle lane takes its snapshot (dogfood F-424)", async () => {
  const repo = seed();
  const { remoteExec } = await import("../../dist/cli/remote.js");
  const { git } = await import("../fixtures/helpers.js");
  // A dirty working tree is what --uncommitted would snapshot; nothing may be sent for a command that cannot run.
  repo.write("src/counter.ts", "export const next = (n: number) => n + 3;\n");
  const objects = () => Number(git(repo.dir, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).trim().split("\n").length);
  const objectsBefore = objects();
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; throw new Error("the network is not reached"); };
  const said = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { said.push(String(chunk)); return true; };
  try {
    // The executor's refusal sits behind the forwarding: by then the flag is a snapshot commit and the server resumes the run on its recorded range.
    assert.equal(await remoteExec("https://pir.invalid", ["--cwd", repo.dir, "find", "--uncommitted", "--resume", "latest", "--json"], {}), 2);
    assert.equal(await remoteExec("https://pir.invalid", ["--cwd", repo.dir, "find", "--uncommitted", "--resume=latest", "--json"], {}), 2, "the = form as well");
    assert.equal(await remoteExec("https://pir.invalid", ["--cwd", repo.dir, "find", "--uncommitted", "--resume-force", "--resume", "latest"], {}), 2, "and --resume-force, a resume's flag too");
    // The flag as the token it is, not as an entry of the map a value fills: --resume-force never has one, and alone it reached the snapshot (dogfood F-443).
    assert.equal(await remoteExec("https://pir.invalid", ["--cwd", repo.dir, "find", "--uncommitted", "--resume-force"], {}), 2, "a bare --resume-force");
  } finally {
    process.stderr.write = write;
    globalThis.fetch = originalFetch;
  }
  assert.equal(said.filter((line) => /--resume continues the run's own range, and --uncommitted starts a review of the working tree — remove one/.test(line)).length, 4, "each says what the executor would have");
  assert.equal(fetches, 0, "no request left the machine");
  assert.equal(objects(), objectsBefore, "and no snapshot commit was written into the repository");
  repo.cleanup();
});
