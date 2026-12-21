import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTempGitRepo, submitVerdictWithEvidence } from "../fixtures/helpers.js";
import { createAppContext } from "../../dist/app/context.js";
import { auditIssues } from "../../dist/core/supervisor.js";
import { onRunEvent } from "../../dist/observability/run-events.js";
import { ResumeRefusedError, RESUME_HEARTBEAT_STALE_MS } from "../../dist/core/resume.js";

/**
 * `audit --resume` (ADR 0029 Part II): a stopped or interrupted audit
 * continues under its own run id, from what its rows say — the ledger rows
 * (reviewed units are not run again, a failed unit runs again while attempts
 * are left, a blocked unit stays blocked), the finding rows (a candidate is
 * verified where it stood, a verdict stands as the user left it) and the
 * checkpoint (carry-over, round history, tokens spent).
 */

async function fixture(prefix = "pir-audit-resume-") {
  const repo = createTempGitRepo(prefix);
  repo.write("src/a/util.ts", "export const id = (x) => x;\n");
  repo.write("src/b/calc.ts", "export const add = (a, b) => a + b;\n");
  repo.commit("code");
  const dbPath = path.join(repo.dir, "memory.sqlite");
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath });
  return { repo, dbPath, ctx, cleanup() { try { ctx.memory.close(); } catch { /* closed by the test */ } repo.cleanup(); } };
}

function factory(reviewer, verifier) {
  const sessions = [];
  return {
    sessions,
    async createSession(config) {
      sessions.push(config);
      return {
        async prompt(text) {
          const tools = (name) => {
            const found = config.tools.find((tool) => tool.name === name);
            assert.ok(found, `missing tool ${name}`);
            return found;
          };
          await (config.systemRole === "code reviewer" ? reviewer : verifier)(tools, text, config);
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        getUsage: () => ({ inputTokens: 10, outputTokens: 2, totalTokens: 12 }),
        dispose() {},
      };
    },
  };
}

function idleFactory() {
  const refuse = async () => { assert.fail("no session may start"); };
  return factory(refuse, refuse);
}

function ownedFromPrompt(prompt) {
  return [...prompt.matchAll(/^- (\S+) \((?:from line \d+ to end|lines \d+-\d+)\)/gm)].map((match) => match[1]);
}

const refused = (pattern) => (error) => error instanceof ResumeRefusedError && pattern.test(error.message);

/** A reviewer that covers its unit: pinned reads of every owned file, then finishes. */
const coverAndFinish = async (tools, prompt) => {
  const owned = ownedFromPrompt(prompt);
  for (const file of owned) {
    const read = await tools("read_code").execute({ path: file });
    assert.ok(!read.text.startsWith("ERROR"), read.text);
  }
  await tools("finish_round").execute({ summary: `covered ${owned.join(", ")}`, nextFocus: [], needsMoreRounds: false });
  return owned;
};

const confirmVerifier = async (tools) => {
  await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "reachable at the pinned snapshot" }, "src/a/util.ts");
};

test("audit resume: a budget-stopped audit continues under its own id; reviewed units are reused and the queued candidate is verified", async () => {
  const f = await fixture();
  let reviewerRuns = 0;
  const first = factory(async (tools, prompt) => {
    reviewerRuns += 1;
    const owned = ownedFromPrompt(prompt);
    for (const file of owned) await tools("read_code").execute({ path: file });
    if (reviewerRuns === 1) {
      await tools("record_candidate").execute({
        title: "Unused guard", claim: "Snapshot defect reachable in the first unit", trigger: "normal operation",
        category: "correctness", severity: "P1",
        anchors: [{ path: owned[0], startLine: 1 }],
        evidence: [{ kind: "code", path: owned[0], startLine: 1, excerpt: "export const" }],
      });
    }
    await tools("finish_round").execute({ summary: `covered ${owned.join(", ")}`, nextFocus: [], needsMoreRounds: false });
  }, confirmVerifier);
  try {
    // Started under a wall clock too: one more limit a resume inherits, as a length (dogfood F-350).
    const before = await auditIssues({ ...f.ctx, factory: first, options: { maxTokens: 1, maxWallClockMs: 3_600_000 } });
    assert.equal(before.limits.maxWallClockMs, 3_600_000);
    assert.equal(before.stoppedBecause, "token budget exhausted (12 tokens)");
    assert.equal(before.incomplete, true);
    assert.equal(reviewerRuns, 1, "the ceiling stopped the audit after its first unit");
    assert.equal(before.units.filter((unit) => unit.state === "reviewed").length, 1);
    assert.equal(before.pendingCandidates, 1, "the unit's candidate waits for its verifier");
    const candidateRows = f.ctx.memory.findings.list({ status: "candidate" });
    assert.equal(candidateRows.length, 1);
    assert.equal(f.ctx.memory.checkpoints.load(before.runId).resumable, true);
    assert.equal(before.resumed, false);
    assert.equal(before.limits.maxTokens, 1);

    // Resumed with a ceiling that lets the rest of the audit run; the wall clock the run started with is inherited as a length, as every other limit is (dogfood F-350).
    const second = factory(coverAndFinish, confirmVerifier);
    const after = await auditIssues({ ...f.ctx, factory: second, options: { maxTokens: 1_000, resume: { selector: before.runId } } });
    assert.equal(after.limits.maxWallClockMs, 3_600_000, "the resumed segment runs under the run's own wall clock, measured afresh");
    assert.equal(f.ctx.memory.checkpoints.load(after.runId).checkpoint.limits.maxWallClockMs, 3_600_000, "and the checkpoint it writes keeps it for a later segment");

    assert.equal(after.runId, before.runId, "one run, one id");
    assert.equal(after.resumed, true);
    assert.equal(after.stoppedBecause, "audit discovery complete");
    assert.equal(after.incomplete, false);
    assert.equal(after.limits.maxTokens, 1_000);
    // Only what was left ran: the units not yet reviewed, and the queued candidate's verifier — never the reviewed unit, never a second discovery of the candidate.
    const remainingUnits = before.units.filter((unit) => unit.state !== "reviewed").length;
    assert.equal(second.sessions.filter((config) => config.systemRole === "code reviewer").length, remainingUnits);
    assert.equal(second.sessions.filter((config) => config.systemRole === "finding verifier").length, 1);
    // The candidate row became its verdict's row in place — same row, same display id, nothing inserted twice.
    const row = f.ctx.memory.findings.get(candidateRows[0].id);
    assert.equal(row.status, "confirmed");
    assert.equal(row.displayId, candidateRows[0].displayId);
    assert.equal(f.ctx.memory.findings.listByRun(after.runId).length, 1);
    // The whole run: rounds and tokens of both segments, one coverage ledger, one run row.
    assert.equal(after.rounds.length, before.rounds.length + 2, "the drain round and the remaining unit's round");
    assert.equal(after.rounds[0].round, 1);
    assert.equal(after.estimatedTokens, before.estimatedTokens + second.sessions.length * 12);
    assert.equal(after.usage.totalTokens, after.estimatedTokens);
    assert.equal(after.coverage.batchesCompleted, after.coverage.batchesTotal);
    assert.equal(after.coverage.filesReviewed, after.coverage.filesInScope);
    const stored = f.ctx.memory.checkpoints.load(after.runId);
    assert.equal(stored.resumable, false, "a finished audit has nothing left to continue");
    assert.equal(stored.checkpoint.resumes.length, 1);
    assert.equal(stored.checkpoint.resumes[0].limits.maxTokens, 1_000);
    assert.equal(stored.checkpoint.resumes[0].fromStoppedBecause, "token budget exhausted (12 tokens)");
    assert.equal(stored.checkpoint.startedAt, f.ctx.memory.findings.runById(after.runId).startedAt);
    assert.equal(f.ctx.memory.findings.runById(after.runId).status, "completed");
    assert.equal(f.ctx.memory.store.get("SELECT COUNT(*) AS n FROM review_runs").n, 1, "one run, one row");
  } finally { f.cleanup(); }
});

test("audit resume: the queue restored from the run's rows is drained most severe first, as a live audit drains the one it discovered (dogfood F-373)", async () => {
  const f = await fixture();
  const first = factory(async (tools, prompt) => {
    const owned = ownedFromPrompt(prompt);
    for (const file of owned) await tools("read_code").execute({ path: file });
    // Discovery order is the reviewer's: the minor candidate first.
    for (const [title, severity] of [["Minor naming", "P3"], ["Reachable crash", "P0"]]) {
      await tools("record_candidate").execute({
        title, claim: `${title} in the first unit`, trigger: "normal operation",
        category: "correctness", severity,
        anchors: [{ path: owned[0], startLine: 1 }],
        evidence: [{ kind: "code", path: owned[0], startLine: 1, excerpt: "export const" }],
      });
    }
    await tools("finish_round").execute({ summary: `covered ${owned.join(", ")}`, nextFocus: [], needsMoreRounds: false });
  }, confirmVerifier);
  try {
    // The ceiling stops the audit before its first drain: both candidates wait for the resumed segment.
    const before = await auditIssues({ ...f.ctx, factory: first, options: { maxTokens: 1 } });
    assert.equal(before.pendingCandidates, 2);
    assert.deepEqual(f.ctx.memory.findings.listByRun(before.runId).map((row) => row.severity), ["P3", "P0"], "the rows stand in discovery order");

    const order = [];
    const second = factory(coverAndFinish, async (tools, text) => {
      order.push(/Reachable crash/.test(text) ? "P0" : "P3");
      await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "reachable at the pinned snapshot" }, "src/a/util.ts");
    });
    const after = await auditIssues({ ...f.ctx, factory: second, options: { maxTokens: 1_000, resume: { selector: before.runId } } });
    assert.equal(order.length, 2, "each queued candidate is verified once");
    assert.deepEqual(order, ["P0", "P3"], "the restored queue is drained most severe first, not in row order");
    assert.equal(after.incomplete, false);
  } finally { f.cleanup(); }
});

test("audit resume: a unit failed with attempts left runs again; a reviewed unit is not", async () => {
  const f = await fixture();
  let reviewerRuns = 0;
  const first = factory(async (tools, prompt) => {
    reviewerRuns += 1;
    if (reviewerRuns === 1) throw new Error("provider down");
    await coverAndFinish(tools, prompt);
  }, confirmVerifier);
  try {
    const before = await auditIssues({ ...f.ctx, factory: first });
    assert.equal(before.stoppedBecause, "audit discovery complete");
    assert.equal(before.incomplete, true, "a failed unit leaves the audit incomplete");
    const failed = before.units.filter((unit) => unit.state === "failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].attempts, 1);
    assert.equal(before.units.filter((unit) => unit.state === "reviewed").length, 1);
    assert.equal(f.ctx.memory.checkpoints.load(before.runId).resumable, true, "the failed unit has an attempt left under the cap");

    const progress = [];
    const second = factory(coverAndFinish, confirmVerifier);
    const after = await auditIssues({ ...f.ctx, factory: second, options: { resume: { selector: before.runId } }, onProgress: (event) => progress.push(event.message) });
    assert.equal(after.resumed, true);
    assert.equal(after.incomplete, false);
    assert.equal(second.sessions.filter((config) => config.systemRole === "code reviewer").length, 1, "only the failed unit runs again");
    assert.ok(progress.some((message) => /^unit .* attempt 2\/2/.test(message)), "its attempt count carried over the resume");
    const unit = after.units.find((candidate) => candidate.id === failed[0].id);
    assert.equal(unit.state, "reviewed");
    assert.equal(unit.attempts, 2);
    assert.equal(after.coverage.filesFailed, 0);
    assert.equal(after.coverage.batchesCompleted, after.coverage.batchesTotal);
    assert.equal(f.ctx.memory.findings.runById(after.runId).status, "completed");
  } finally { f.cleanup(); }
});

test("audit resume: an attempt is on its unit's row from the moment its session opens — one a kill interrupts mid-session is spent all the same (dogfood F-405)", async () => {
  const f = await fixture();
  let reviewerRuns = 0;
  let midAttempt = null;
  const first = factory(async (tools, prompt) => {
    reviewerRuns += 1;
    if (reviewerRuns === 1) {
      // Read from inside the session: the attempt is in flight, and nothing of it has returned — not to a failure path either.
      const running = f.ctx.memory.findings.latestRun("audit");
      midAttempt = { status: running.status, units: f.ctx.memory.audit.units(running.id).map(({ unitId, state, attempts }) => ({ unitId, state, attempts })) };
      throw new Error("provider down");
    }
    await coverAndFinish(tools, prompt);
  }, confirmVerifier);
  try {
    const before = await auditIssues({ ...f.ctx, factory: first });
    const failed = before.units.filter((unit) => unit.state === "failed");
    assert.equal(failed.length, 1);
    assert.equal(midAttempt.status, "running");
    assert.deepEqual(midAttempt.units, [{ unitId: failed[0].id, state: "in-progress", attempts: 1 }], "the unit's row says the attempt is being made, before the session can die");

    const progress = [];
    const second = factory(coverAndFinish, confirmVerifier);
    const after = await auditIssues({ ...f.ctx, factory: second, options: { resume: { selector: before.runId } }, onProgress: (event) => progress.push(event.message) });
    assert.equal(second.sessions.filter((config) => config.systemRole === "code reviewer").length, 1);
    assert.ok(progress.some((message) => /^unit .* attempt 2\/2/.test(message)), "the attempt a kill could have interrupted is the resume's first one's predecessor, not a number to use again");
  } finally { f.cleanup(); }
});

test("audit resume: a blocked unit stays blocked, and an audit with nothing left to run is not resumable", async () => {
  const f = await fixture();
  // The reviewer finishes without the pinned owned-file reads: attempt 1 re-queues it, attempt 2 blocks it.
  const first = factory(async (tools) => {
    await tools("finish_round").execute({ summary: "done without reading", nextFocus: [], needsMoreRounds: false });
  }, confirmVerifier);
  try {
    const before = await auditIssues({ ...f.ctx, factory: first });
    assert.equal(before.incomplete, true);
    assert.ok(before.units.every((unit) => unit.state === "blocked"));
    assert.equal(f.ctx.memory.checkpoints.load(before.runId).resumable, false, "a blocked unit is not work a resume picks up");
    const idle = idleFactory();
    await assert.rejects(
      auditIssues({ ...f.ctx, factory: idle, options: { resume: { selector: before.runId } } }),
      refused(/has nothing a resume can continue: no work unit is left to run and no candidate awaits verification — start a new audit$/),
    );
    assert.equal(idle.sessions.length, 0);
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("audit"), null);
  } finally { f.cleanup(); }
});

test("audit resume: the run's own ceiling, scope, snapshot and model are checked before any session", async () => {
  const f = await fixture();
  let reviewerRuns = 0;
  const first = factory(async (tools, prompt) => {
    reviewerRuns += 1;
    const owned = ownedFromPrompt(prompt);
    for (const file of owned) await tools("read_code").execute({ path: file });
    if (reviewerRuns === 1) {
      await tools("record_candidate").execute({
        title: "Unused guard", claim: "Snapshot defect reachable in the first unit", trigger: "normal operation",
        category: "correctness", severity: "P1",
        anchors: [{ path: owned[0], startLine: 1 }],
        evidence: [{ kind: "code", path: owned[0], startLine: 1, excerpt: "export const" }],
      });
    }
    await tools("finish_round").execute({ summary: `covered ${owned.join(", ")}`, nextFocus: [], needsMoreRounds: false });
  }, confirmVerifier);
  const idle = idleFactory();
  try {
    const before = await auditIssues({ ...f.ctx, factory: first, options: { maxTokens: 1 } });
    const { runId } = before;
    const later = f.repo.commit("later");
    // A ceiling still spent — inherited or restated — would stop the resume at once.
    await assert.rejects(
      auditIssues({ ...f.ctx, factory: idle, options: { resume: { selector: runId } } }),
      refused(/has already spent 12 tokens, and tokens are cumulative across a resume: --max-tokens must be above that or unlimited \(try --max-tokens 18\)$/),
    );
    await assert.rejects(
      auditIssues({ ...f.ctx, factory: idle, options: { maxTokens: 1, resume: { selector: runId } } }),
      refused(/--max-tokens must be above that or unlimited/),
    );
    // Another model, another scope, another snapshot commit: each is the caller's to fix, named with both sides.
    await assert.rejects(auditIssues({ ...f.ctx, factory: idle, options: { maxTokens: 100, model: "other/model", resume: { selector: runId } } }), refused(/model differs from the run's/));
    await assert.rejects(auditIssues({ ...f.ctx, factory: idle, options: { maxTokens: 100, includePaths: ["src/a"], resume: { selector: runId } } }), refused(/the audit's scope differs: run .* audits the whole snapshot, the request names --path src\/a — a resume audits the run's own scope$/));
    await assert.rejects(auditIssues({ ...f.ctx, factory: idle, options: { maxTokens: 100, head: "main", resume: { selector: runId } } }), refused(new RegExp(`head differs from the run's: run ${runId} audits commit ${before.head}, the request names main \\(${later}\\)`)));
    assert.equal(f.ctx.memory.findings.runById(runId).status, "incomplete", "no refused resume touched the run");
    assert.equal(idle.sessions.length, 0);

    // A live heartbeat: refused, unless the caller forces it and knows the process is gone.
    f.ctx.memory.store.run("UPDATE review_runs SET status = 'running', finished_at = NULL, updated_at = ? WHERE id = ?", Date.now(), runId);
    await assert.rejects(auditIssues({ ...f.ctx, factory: idle, options: { maxTokens: 100, resume: { selector: runId } } }), refused(/looks live — its heartbeat is \d+s old/));
    f.ctx.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);
    // No scope flag: the run's own scope is inherited, and the audit goes on to finish.
    const resumed = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 100, resume: { selector: runId } } });
    assert.equal(resumed.runId, runId);
    assert.equal(resumed.incomplete, false);
    assert.equal(f.ctx.memory.findings.runById(runId).status, "completed");
  } finally { f.cleanup(); }
});

test("audit resume: a unit interrupted on its last attempt is not run again — it stands as failed, and the rest of the audit goes on (dogfood F-376)", async () => {
  const f = await fixture();
  let reviewerSessions = 0;
  // Attempt 1 finishes without the pinned reads, so the unit is re-queued; attempt 2's session never starts, and the audit fails there — with the unit recorded in progress, out of attempts.
  const first = factory(async (tools) => {
    await tools("finish_round").execute({ summary: "done without reading", nextFocus: [], needsMoreRounds: false });
  }, confirmVerifier);
  const createSession = first.createSession;
  first.createSession = async (config) => {
    if (config.systemRole === "code reviewer" && ++reviewerSessions === 2) throw new Error("provider down");
    return createSession(config);
  };
  try {
    await assert.rejects(auditIssues({ ...f.ctx, factory: first }), /provider down/);
    const failed = f.ctx.memory.findings.latestRun("audit");
    assert.equal(failed.status, "failed");
    const spent = f.ctx.memory.audit.units(failed.id).find((row) => row.state === "in-progress");
    assert.ok(spent, "the unit died in progress");
    assert.equal(spent.attempts, 2, "on its last allowed attempt");
    assert.equal(f.ctx.memory.checkpoints.load(failed.id).resumable, true, "the other unit is still to run");

    const progress = [];
    const second = factory(coverAndFinish, confirmVerifier);
    const after = await auditIssues({ ...f.ctx, factory: second, options: { resume: { selector: failed.id } }, onProgress: (event) => progress.push(event.message) });
    assert.equal(after.resumed, true);
    assert.equal(second.sessions.filter((config) => config.systemRole === "code reviewer").length, 1, "only the untouched unit runs");
    assert.ok(progress.some((message) => /^unit .* attempt 1\/2/.test(message)), "under its own count");
    assert.ok(!progress.some((message) => /attempt 3\/2/.test(message)), "no attempt past the cap");
    assert.ok(progress.some((message) => /^unit .*not run again — its last attempt \(2\/2\) was interrupted, so it stands as failed$/.test(message)), "and the line says what became of the other");
    const unit = after.units.find((candidate) => candidate.id === spent.unitId);
    assert.equal(unit.state, "failed");
    assert.equal(unit.attempts, 2);
    assert.equal(f.ctx.memory.audit.units(after.runId).find((row) => row.unitId === spent.unitId).state, "failed", "its row says so too");
    assert.equal(after.incomplete, true, "a failed unit leaves the audit incomplete, as one that failed live does");
    assert.equal(f.ctx.memory.checkpoints.load(after.runId).resumable, false, "with nothing left to schedule or verify");
  } finally { f.cleanup(); }
});

test("audit resume: a scope spelled another way is the run's own scope — a resume naming it is not refused (dogfood F-377)", async () => {
  const f = await fixture();
  const idle = idleFactory();
  try {
    // A run that audits the whole tree: no --path was given. `.` and `./` select what no path selects, so neither is another scope.
    for (const spelled of [["."], ["./"]]) {
      const before = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1 } });
      assert.equal(before.stoppedBecause, "token budget exhausted (12 tokens)");
      const after = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1_000, includePaths: spelled, resume: { selector: before.runId } } });
      assert.equal(after.runId, before.runId, `--path ${spelled[0]} names the run's own scope`);
      assert.equal(after.incomplete, false);
      assert.equal(f.ctx.memory.findings.runById(after.runId).status, "completed");
    }
    // The same paths in another order are the same scope, and a directory with a trailing slash is the directory.
    const scoped = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1, includePaths: ["src/a", "src/b"], skipGlobs: ["c/**", "d/**"] } });
    assert.equal(scoped.stoppedBecause, "token budget exhausted (12 tokens)");
    const reordered = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1_000, includePaths: ["./src/b/", "src/a/"], skipGlobs: ["d/**", "c/**"], resume: { selector: scoped.runId } } });
    assert.equal(reordered.runId, scoped.runId, "the same paths in another order, spelled another way, are the run's own scope");
    assert.equal(reordered.incomplete, false);
    // Another scope is still refused, in any spelling.
    const narrower = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1, includePaths: ["src/a", "src/b"] } });
    await assert.rejects(auditIssues({ ...f.ctx, factory: idle, options: { maxTokens: 1_000, includePaths: ["src/a/"], resume: { selector: narrower.runId } } }), refused(/the audit's scope differs: run .* audits --path src\/a, src\/b, the request names --path src\/a\/ — a resume audits the run's own scope$/));
  } finally { f.cleanup(); }
});

test("audit resume: an audit that failed with no work left is written not resumable, so latest passes it over (dogfood F-378)", async () => {
  const f = await fixture();
  const first = factory(coverAndFinish, confirmVerifier);
  // The checkpoint after the last unit fails to write: the audit fails with every unit reviewed and nothing queued.
  const save = f.ctx.memory.checkpoints.save.bind(f.ctx.memory.checkpoints);
  let saves = 0;
  f.ctx.memory.checkpoints.save = (runId, checkpoint, resumable) => {
    saves += 1;
    if (saves === 3) throw new Error("disk full");
    return save(runId, checkpoint, resumable);
  };
  try {
    await assert.rejects(auditIssues({ ...f.ctx, factory: first }), /disk full/);
    const failed = f.ctx.memory.findings.latestRun("audit");
    assert.equal(failed.status, "failed");
    assert.equal(first.sessions.filter((config) => config.systemRole === "code reviewer").length, 2, "both units had run");
    assert.equal(f.ctx.memory.checkpoints.load(failed.id).resumable, false, "nothing is left to pick up");
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("audit"), null);
    const idle = idleFactory();
    await assert.rejects(auditIssues({ ...f.ctx, factory: idle, options: { resume: { selector: failed.id } } }), refused(/failed with nothing a resume can continue: no work unit is left to schedule and no candidate awaits verification — start a new audit$/));
    assert.equal(idle.sessions.length, 0);
  } finally { f.cleanup(); }
});

test("audit resume: a verdict row an earlier segment wrote stands as the user left it", async () => {
  const f = await fixture();
  let reviewerRuns = 0;
  const first = factory(async (tools, prompt) => {
    reviewerRuns += 1;
    const owned = ownedFromPrompt(prompt);
    for (const file of owned) await tools("read_code").execute({ path: file });
    if (reviewerRuns === 1) {
      await tools("record_candidate").execute({
        title: "Unused guard", claim: "Snapshot defect reachable in the first unit", trigger: "normal operation",
        category: "correctness", severity: "P1",
        anchors: [{ path: owned[0], startLine: 1 }],
        evidence: [{ kind: "code", path: owned[0], startLine: 1, excerpt: "export const" }],
      });
    }
    await tools("finish_round").execute({ summary: `covered ${owned.join(", ")}`, nextFocus: [], needsMoreRounds: false });
  }, confirmVerifier);
  try {
    // The first unit runs and its candidate is verified (24 tokens); the ceiling then stops the audit before the second unit.
    const before = await auditIssues({ ...f.ctx, factory: first, options: { maxTokens: 20 } });
    assert.match(before.stoppedBecause, /^token budget exhausted/);
    assert.equal(before.incomplete, true);
    const confirmed = before.findings.find((row) => row.status === "confirmed");
    assert.ok(confirmed, "the first unit's candidate was verified in the first segment");
    assert.equal(before.units.filter((unit) => unit.state === "reviewed").length, 1);
    // Between the segments the user decides it is expected (`pir feedback F-N expected`): the row is the record of that decision.
    f.ctx.memory.findings.updateStatus(confirmed.id, "expected");
    const decided = f.ctx.memory.findings.get(confirmed.id);

    const second = factory(coverAndFinish, confirmVerifier);
    const after = await auditIssues({ ...f.ctx, factory: second, options: { maxTokens: 1_000, resume: { selector: before.runId } } });
    assert.equal(after.incomplete, false);
    assert.equal(second.sessions.filter((config) => config.systemRole === "code reviewer").length, 1, "only the remaining unit ran");
    const row = f.ctx.memory.findings.get(confirmed.id);
    assert.equal(row.status, "expected");
    assert.equal(row.updatedAt, decided.updatedAt, "the resumed segment did not touch the row an earlier one verified");
    assert.equal(after.findings.find((finding) => finding.id === confirmed.id).status, "expected", "and reports it as it stands");
    assert.equal(f.ctx.memory.findings.listByRun(after.runId).length, 1, "no finding was written twice");
  } finally { f.cleanup(); }
});

test("audit resume: a process that died inside its first unit continues from the checkpoint written before it", async () => {
  const f = await fixture();
  let first = true;
  const dying = factory(async (tools, prompt) => {
    if (first) {
      first = false;
      // The first unit's reviewer: the process dies inside it, before any unit finishes.
      f.ctx.memory.close();
      throw new Error("process died");
    }
    await coverAndFinish(tools, prompt);
  }, confirmVerifier);
  await assert.rejects(auditIssues({ ...f.ctx, factory: dying, options: { maxTokens: 1_000 } }));
  const again = await createAppContext(f.repo.dir, { noSyncIndex: true, dbPath: f.dbPath });
  try {
    const runId = again.memory.findings.latestRun("audit").id;
    const stored = again.memory.checkpoints.load(runId);
    assert.ok(stored, "a checkpoint exists although no unit finished");
    assert.equal(stored.round, 0);
    assert.equal(stored.resumable, true);
    assert.equal(stored.checkpoint.stoppedBecause, null);
    again.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);
    const after = await auditIssues({ ...again, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1_000, resume: { selector: runId } } });
    assert.equal(after.runId, runId);
    assert.equal(after.resumed, true);
    assert.equal(after.incomplete, false);
    assert.equal(after.units.length, 2);
    assert.equal(after.units.filter((unit) => unit.state === "reviewed").length, 2, "every unit ran once, from the start");
  } finally {
    try { again.memory.close(); } catch { /* already closed by the test */ }
    f.cleanup();
  }
});

test("audit resume: a unit attempt that failed is not a round the audit ran — its checkpoint counts the rounds that completed, and the resume schedules the unit again (dogfood F-331)", async () => {
  const f = await fixture();
  try {
  let reviewerSessions = 0;
  const healthy = factory(coverAndFinish, confirmVerifier);
  const failing = {
    async createSession(config) {
      // The second unit's session cannot even be opened — a failure outside the reviewer session, which the audit does not turn into a unit's failed attempt: the attempt has begun and left no round record.
      if (config.systemRole === "code reviewer" && ++reviewerSessions === 2) throw new Error("session crashed on the second unit");
      return healthy.createSession(config);
    },
  };
  await assert.rejects(auditIssues({ ...f.ctx, factory: failing, options: { maxTokens: 1_000 } }), /session crashed on the second unit/);
  const failed = f.ctx.memory.findings.latestRun("audit");
  assert.equal(failed.status, "failed");
  const stored = f.ctx.memory.checkpoints.load(failed.id);
  assert.equal(stored.resumable, true, "a unit is still to run: a resume picks the audit up");
  assert.equal(stored.checkpoint.round, 1, "one unit finished: the checkpoint counts that, as the one at a unit boundary does");

  const after = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1_000, resume: { selector: failed.id } } });
  assert.equal(after.resumed, true);
  assert.deepEqual(after.rounds.map((round) => round.round), [1, 2], "the unit whose attempt failed is the resumed segment's own round, not one skipped past");
  assert.equal(after.units.filter((unit) => unit.state === "reviewed").length, 2);
  } finally { f.cleanup(); }
});

test("audit resume: a checkpoint a build before the failed-attempt fix wrote counts the attempt that failed — the resume reads the rounds that completed (dogfood F-383)", async () => {
  const f = await fixture();
  try {
    let reviewerSessions = 0;
    const healthy = factory(coverAndFinish, confirmVerifier);
    const failing = {
      async createSession(config) {
        if (config.systemRole === "code reviewer" && ++reviewerSessions === 2) throw new Error("session crashed on the second unit");
        return healthy.createSession(config);
      },
    };
    await assert.rejects(auditIssues({ ...f.ctx, factory: failing, options: { maxTokens: 1_000 } }), /session crashed on the second unit/);
    const failed = f.ctx.memory.findings.latestRun("audit");
    // What an earlier build's failure path wrote: the attempt it failed in counted, with the one record that completed.
    const stored = f.ctx.memory.checkpoints.load(failed.id);
    const old = { ...stored.checkpoint, round: 2, loop: { ...stored.checkpoint.loop, review: { ...stored.checkpoint.loop.review, round: 2 } } };
    f.ctx.memory.checkpoints.save(failed.id, old, true);
    assert.equal(f.ctx.memory.checkpoints.load(failed.id).round, 2);

    const after = await auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1_000, resume: { selector: failed.id } } });
    assert.equal(after.resumed, true);
    assert.deepEqual(after.rounds.map((round) => round.round), [1, 2], "round 2 is the resumed segment's own round");
    assert.equal(after.units.filter((unit) => unit.state === "reviewed").length, 2);
    assert.equal(f.ctx.memory.findings.runById(failed.id).rounds, 2);
  } finally { f.cleanup(); }
});

test("audit resume: a process that died after its last unit, before it wrote the run down, has the run written down by the resume — no session, no refusal (dogfood F-343)", async () => {
  const f = await fixture();
  const memory = f.ctx.memory;
  const finishRun = memory.findings.finishRun.bind(memory.findings);
  try {
    // Both units are reviewed and the last one's checkpoint is written; the process then dies inside the terminal transaction, before the run's final status is.
    memory.findings.finishRun = () => { throw new Error("process died before writing the run down"); };
    await assert.rejects(auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1_000 } }), /process died before writing the run down/);
    memory.findings.finishRun = finishRun;
    const runId = memory.findings.latestRun("audit").id;
    assert.equal(memory.findings.runById(runId).status, "running", "the row never learned the audit was over");
    const stored = memory.checkpoints.load(runId);
    assert.equal(stored.resumable, true, "the last unit's checkpoint says the audit may be continued");
    memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);

    // Every unit is reviewed and nothing is queued: on a row still running, that is the crash, and the run is written down rather than refused.
    const after = await auditIssues({ ...f.ctx, factory: idleFactory(), options: { maxTokens: 1_000, resume: { selector: runId } } });
    assert.equal(after.resumed, true);
    assert.equal(after.incomplete, false);
    assert.equal(after.units.filter((unit) => unit.state === "reviewed").length, 2);
    assert.equal(memory.findings.runById(runId).status, "completed");
    assert.equal(memory.checkpoints.load(runId).resumable, false, "written down, the audit is a complete one: nothing is left to continue");
  } finally {
    memory.findings.finishRun = finishRun;
    f.cleanup();
  }
});

test("audit resume: a resume that finds the run written down between its read and its reopen is refused — no unit runs, no finding is written twice (dogfood F-425)", async () => {
  const f = await fixture();
  const memory = f.ctx.memory;
  const finishRun = memory.findings.finishRun.bind(memory.findings);
  try {
    memory.findings.finishRun = () => { throw new Error("process died before writing the run down"); };
    await assert.rejects(auditIssues({ ...f.ctx, factory: factory(coverAndFinish, confirmVerifier), options: { maxTokens: 1_000 } }), /process died before writing the run down/);
    memory.findings.finishRun = finishRun;
    const runId = memory.findings.latestRun("audit").id;
    memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);

    // Between this resume's read and its reopen another process ran a whole segment and wrote the run down — its checkpoint, then its row. The reopen is synchronous, so the window is entered through it.
    const reopen = memory.findings.reopenRun.bind(memory.findings);
    let overtaken = false;
    memory.findings.reopenRun = (...args) => {
      if (overtaken) return reopen(...args);
      overtaken = true;
      const current = memory.checkpoints.load(runId);
      memory.checkpoints.save(runId, { ...current.checkpoint, resumes: [...(current.checkpoint.resumes ?? []), { segment: 1 }] }, false);
      memory.findings.finishRun(runId, { rounds: 2, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, status: "completed" });
      return reopen(...args);
    };
    // The row is `completed` now — a status the liveness test never refuses — and the checkpoint is the other process's.
    await assert.rejects(
      auditIssues({ ...f.ctx, factory: idleFactory(), options: { maxTokens: 1_000, resume: { selector: runId } } }),
      (error) => error instanceof ResumeRefusedError && /was written down since it was read — another process continued it/.test(error.message),
    );
    assert.equal(memory.findings.runById(runId).status, "completed", "the late resume touched nothing");
    assert.equal(memory.findings.list().length, 0, "and wrote no finding row over the other's run");
  } finally {
    memory.findings.finishRun = finishRun;
    f.cleanup();
  }
});

test("audit resume: the run-end event of a resumed segment carries the run's duration, as its report does (dogfood F-296)", async () => {
  const f = await fixture();
  // The first segment takes a measurable time, so a duration that leaves it out is told apart.
  const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
  let firstReviewer = true;
  const first = factory(async (tools, prompt) => {
    if (firstReviewer) {
      firstReviewer = false;
      await pause();
    }
    await coverAndFinish(tools, prompt);
  }, confirmVerifier);
  const second = factory(coverAndFinish, confirmVerifier);
  const ends = [];
  const off = onRunEvent((event) => { if (event.kind === "run-end") ends.push(event); });
  try {
    const before = await auditIssues({ ...f.ctx, factory: first, options: { maxTokens: 1 } });
    assert.equal(before.incomplete, true);
    const after = await auditIssues({ ...f.ctx, factory: second, options: { maxTokens: 1_000, resume: { selector: before.runId } } });
    assert.equal(after.resumed, true);
    assert.equal(after.incomplete, false);
    assert.deepEqual(ends.map((event) => event.runId), [before.runId, before.runId], "one run-end per segment, under the run's own id");
    assert.ok(ends[0].durationMs >= 30, `the first segment's duration is measurable: ${ends[0].durationMs}`);
    assert.ok(ends[1].durationMs >= ends[0].durationMs, `the resumed segment's event counts the segment before it: ${ends[1].durationMs} vs ${ends[0].durationMs}`);
    // Two reads of one live clock, taken at different points of the same termination path: they agree to within the time between them (dogfood F-398).
    assert.ok(ends[1].durationMs <= after.durationMs && after.durationMs - ends[1].durationMs <= 2_000, `the event says what the report says: ${ends[1].durationMs} vs ${after.durationMs}`);
  } finally {
    off();
    f.cleanup();
  }
});
