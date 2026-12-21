import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTempGitRepo, readWholeDiff, submitVerdictWithEvidence } from "../fixtures/helpers.js";
import { createAppContext } from "../../dist/app/context.js";
import { auditIssues, findIssues } from "../../dist/core/supervisor.js";
import { RUN_HEARTBEAT_INTERVAL_MS } from "../../dist/observability/run-events.js";

/**
 * Run checkpoints: the supervisor writes one at every round boundary and at
 * every terminal path, and it holds exactly what a later resume needs. The
 * resume itself is another change's; these tests pin what is stored.
 */

async function fixture(prefix = "pir-test-") {
  const repo = createTempGitRepo(prefix);
  repo.write("src/counter.ts", "export const next = (n: number) => n + 1;\n");
  repo.commit("baseline");
  repo.write("src/counter.ts", "export const next = (n: number) => n + 2;\n");
  repo.commit("change");
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "memory.sqlite") });
  return { repo, ctx, cleanup() { ctx.memory.close(); repo.cleanup(); } };
}

/** The review-loop harness: every reviewer reads the diff first, so none of these tests is about a coverage pass. */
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
          if (config.systemRole === "code reviewer") await readWholeDiff(tools);
          await (config.systemRole === "code reviewer" ? reviewer : verifier)(tools, text, config);
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        dispose() {},
      };
    },
  };
}

async function record(tools, index, severity = "P1") {
  const result = await tools("record_candidate").execute({
    title: `Defect ${index}`, claim: `Independent failure ${index}`, trigger: `input path ${index}`,
    category: "correctness", severity,
    anchors: [{ path: "src/counter.ts", startLine: 1 }],
    evidence: [{ kind: "code", path: "src/counter.ts", startLine: 1, excerpt: "n + 2" }],
  });
  assert.ok(!result.text.startsWith("ERROR"), result.text);
}

async function finish(tools, nextFocus = []) {
  const result = await tools("finish_round").execute({ summary: "Inspected counter changes", nextFocus, needsMoreRounds: nextFocus.length > 0 });
  assert.ok(!result.text.startsWith("ERROR"), result.text);
}

const reject = async (tools) => {
  await submitVerdictWithEvidence(tools, { verdict: "rejected", rationale: "The caller rules this input out" }, "src/counter.ts");
};

function checkpoint(ctx, runId) {
  const row = ctx.memory.checkpoints.load(runId);
  assert.ok(row, "the run left a checkpoint");
  return row;
}

test("find: a run stopped by its round limit leaves a resumable checkpoint that names every candidate's row", async () => {
  const f = await fixture();
  const sessions = factory(async (tools) => {
    for (let i = 0; i < 3; i++) await record(tools, i);
    await finish(tools);
  }, reject);
  try {
    const out = await findIssues({ ...f.ctx, factory: sessions, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    assert.equal(out.stoppedBecause, "max rounds reached (1)");
    assert.equal(out.incomplete, true);

    const row = checkpoint(f.ctx, out.runId);
    assert.equal(row.schemaVersion, 1);
    assert.equal(row.resumable, true);
    assert.equal(row.round, 1);
    const cp = row.checkpoint;
    assert.equal(cp.schemaVersion, 1);
    assert.equal(cp.mode, "change");
    assert.equal(cp.stoppedBecause, "max rounds reached (1)");
    assert.equal(cp.startedAt, f.ctx.memory.findings.runById(out.runId).startedAt, "the checkpoint keeps the run's own start");
    assert.equal(cp.resumes.length, 0);

    // The identity a resume compares its inputs against.
    assert.equal(cp.identity.mode, "change");
    assert.equal(cp.identity.base, out.base);
    assert.equal(cp.identity.head, out.head);
    assert.ok(cp.identity.model === null || typeof cp.identity.model === "string", "the model spec is recorded after the flag > env > pi-settings precedence; null when nothing names one");
    assert.equal(cp.identity.verifierModel, null);
    assert.equal(cp.identity.projectRulesHash, null);
    assert.equal(cp.identity.backgroundSha256, null);
    assert.match(cp.identity.build.digest, /^[0-9a-f]{64}$/);

    // The stop policy a resume inherits.
    assert.deepEqual(cp.limits, { maxRounds: 1, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 1, verifyConcurrency: 1, minConfidence: 0 });
    assert.deepEqual(cp.options, { angles: [], slices: "auto", pluginMode: "auto", manualPlugins: [] });

    // The loop's carry-over, as the next round would have read it.
    const state = cp.loop;
    assert.equal(state.needsReview, false, "the reviewer signaled completion; the round limit is what stopped the run");
    assert.equal(state.coveragePasses, 0);
    assert.deepEqual(state.sliceFailures, []);
    assert.equal(state.review.round, 1);
    assert.equal(state.review.stoppedBecause, "max rounds reached (1)");
    assert.match(state.review.priorSummary, /Inspected counter changes/);
    assert.equal(state.review.rounds.length, 1);
    assert.deepEqual(state.errors, { verificationErrors: 0, uncertaintyReasons: {} });
    assert.equal(state.changeCoverage.paged.length >= 1, true, "the reviewer's diff pages are in the ledger");
    assert.equal(cp.budget.spentTokens, out.estimatedTokens);
    assert.equal(cp.budget.priorDurationMs > 0, true);

    // The candidates in full, and the rows a resume updates instead of writing again.
    assert.equal(state.known.length, 3, "every candidate ever collected");
    assert.equal(state.verified.length, 1);
    assert.equal(state.pending.length, 2);
    assert.equal(state.known.every((candidate) => typeof candidate.identity.normalizedClaim === "string"), true, "what a findings row cannot rebuild is kept");
    const candidateRows = f.ctx.memory.findings.list({ status: "candidate" });
    assert.equal(candidateRows.length, 2);
    for (const ref of state.pending) {
      const known = state.known[ref.index];
      assert.ok(known, "a pending entry points into the known list");
      const persisted = candidateRows.find((candidate) => candidate.id === ref.rowId);
      assert.ok(persisted, "the pending entry names its row");
      assert.equal(persisted.fingerprint, known.identity.fingerprint);
      assert.equal(persisted.displayId && typeof persisted.displayId === "string", true);
    }
    const verifiedRow = f.ctx.memory.findings.get(state.verified[0].rowId);
    assert.equal(verifiedRow.status, "rejected");
    assert.equal(verifiedRow.fingerprint, state.verified[0].identity.fingerprint);
    assert.equal(verifiedRow.runId, out.runId);
  } finally { f.cleanup(); }
});

test("find: a completed run's checkpoint says there is nothing to continue", async () => {
  const f = await fixture();
  const sessions = factory(async (tools) => { await finish(tools); }, reject);
  try {
    const out = await findIssues({ ...f.ctx, factory: sessions });
    assert.equal(out.incomplete, false);
    const row = checkpoint(f.ctx, out.runId);
    assert.equal(row.resumable, false);
    assert.equal(row.checkpoint.stoppedBecause, "reviewer signaled completion");
    assert.equal(row.checkpoint.loop.known.length, 0);
    assert.equal(row.checkpoint.loop.pending.length, 0);
    assert.equal(row.checkpoint.loop.verified.length, 0);
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("change"), null);
  } finally { f.cleanup(); }
});

test("find: a failed run keeps a resumable checkpoint with the rows it wrote on the way out", async () => {
  const f = await fixture();
  const sessions = factory(async (tools) => {
    for (let i = 0; i < 3; i++) await record(tools, i);
    // The session dies after recording its candidates and before finishing: a provider error mid-round.
    throw new Error("provider down");
  }, async () => { assert.fail("no candidate reaches a verifier"); });
  try {
    await assert.rejects(findIssues({ ...f.ctx, factory: sessions }), /provider down/);
    const runId = f.ctx.memory.findings.latestRun("change").id;
    assert.equal(f.ctx.memory.findings.runById(runId).status, "failed");
    const row = checkpoint(f.ctx, runId);
    assert.equal(row.resumable, true, "a failed session is no verdict on the change");
    assert.equal(row.checkpoint.stoppedBecause, "provider down");
    assert.equal(row.checkpoint.loop.pending.length, 3, "the unverified queue is what a resume starts from");
    const candidateRows = f.ctx.memory.findings.list({ status: "candidate" });
    assert.equal(candidateRows.length, 3, "the failure path wrote them, and named them in the checkpoint");
    for (const ref of row.checkpoint.loop.pending) assert.ok(candidateRows.some((candidate) => candidate.id === ref.rowId));
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("change"), runId);
  } finally { f.cleanup(); }
});

test("find: the checkpoint is rewritten at every round boundary while the run is going", async () => {
  const f = await fixture();
  let round = 0;
  const seen = [];
  const sessions = factory(async (tools) => {
    round += 1;
    if (round === 1) {
      await record(tools, 0);
      await finish(tools, ["the counter's callers"]);
    } else {
      // Mid-run, as a second process would read it: the checkpoint is the last round boundary's.
      const runId = f.ctx.memory.store.get("SELECT id FROM review_runs").id;
      seen.push(f.ctx.memory.checkpoints.load(runId));
      await finish(tools);
    }
  }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "src/counter.ts:1 reaches changed arithmetic" }, "src/counter.ts");
  });
  try {
    const out = await findIssues({ ...f.ctx, factory: sessions, options: { maxRounds: 3 } });
    assert.equal(out.rounds.length, 2);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].resumable, true);
    assert.equal(seen[0].round, 1);
    assert.equal(seen[0].checkpoint.stoppedBecause, null, "while the run is going, nothing has stopped it");
    assert.equal(seen[0].checkpoint.loop.review.rounds.length, 1);
    assert.equal(seen[0].checkpoint.loop.verified.length, 1, "the first round's verdict is in");
    assert.equal(seen[0].checkpoint.loop.verified[0].rowId, undefined, "no row exists yet: a change review writes its rows when it ends");
    assert.equal(seen[0].checkpoint.loop.pending.length, 0);

    const final = checkpoint(f.ctx, out.runId);
    assert.equal(final.round, 2);
    assert.equal(final.resumable, false);
    assert.equal(final.checkpoint.loop.review.rounds.length, 2);
  } finally { f.cleanup(); }
});

test("find: the run's heartbeat advances inside a session, not only at round ends", async (t) => {
  const f = await fixture();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  const sessions = factory(async (tools, _text, config) => {
    const heartbeat = () => f.ctx.memory.store.get("SELECT updated_at FROM review_runs").updated_at;
    const before = heartbeat();
    // A minute of streaming with no round boundary in sight.
    now += RUN_HEARTBEAT_INTERVAL_MS + 1;
    config.onEvent({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: "ok" });
    assert.ok(heartbeat() > before, "the session's own events keep the heartbeat alive");
    await finish(tools);
  }, reject);
  try {
    const out = await findIssues({ ...f.ctx, factory: sessions });
    assert.equal(out.incomplete, false);
  } finally { f.cleanup(); }
});

// ---------------------------------------------------------------------------
// Audit: the checkpoint keeps the loop's carry-over; the findings and the
// ledger are rows already.
// ---------------------------------------------------------------------------

async function auditFixture() {
  const repo = createTempGitRepo("pir-audit-");
  repo.write("src/a/util.ts", "export const id = (x) => x;\n");
  repo.write("src/b/calc.ts", "export const add = (a, b) => a + b;\n");
  repo.commit("code");
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "memory.sqlite") });
  return { repo, ctx, cleanup() { ctx.memory.close(); repo.cleanup(); } };
}

function ownedFromPrompt(prompt) {
  return [...prompt.matchAll(/^- (\S+) \((?:from line \d+ to end|lines \d+-\d+)\)/gm)].map((match) => match[1]);
}

function auditFactory(reviewer) {
  return {
    async createSession(config) {
      return {
        async prompt(text) {
          const tools = (name) => {
            const found = config.tools.find((tool) => tool.name === name);
            assert.ok(found, `missing tool ${name}`);
            return found;
          };
          if (config.systemRole === "code reviewer") await reviewer(tools, text);
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        getUsage: () => ({ inputTokens: 10, outputTokens: 2, totalTokens: 12 }),
        dispose() {},
      };
    },
  };
}

test("audit: a budget-stopped audit leaves a resumable checkpoint; a finished one does not", async () => {
  const stopped = await auditFixture();
  const sessions = auditFactory(async (tools, prompt) => {
    for (const file of ownedFromPrompt(prompt)) await tools("read_code").execute({ path: file });
    await tools("finish_round").execute({ summary: "covered", nextFocus: [], needsMoreRounds: false });
  });
  try {
    const out = await auditIssues({ ...stopped.ctx, factory: sessions, options: { maxTokens: 1 } });
    assert.equal(out.incomplete, true);
    assert.match(out.stoppedBecause, /token budget exhausted/);
    const row = checkpoint(stopped.ctx, out.runId);
    assert.equal(row.resumable, true);
    assert.equal(row.round, 1);
    const cp = row.checkpoint;
    assert.equal(cp.mode, "audit");
    assert.match(cp.stoppedBecause, /token budget exhausted/);
    assert.equal(cp.identity.base, null);
    assert.equal(cp.identity.head, out.head);
    assert.equal(cp.limits.maxRounds, null, "an audit has no round limit");
    assert.equal(cp.limits.maxTokens, 1);
    assert.equal(cp.budget.spentTokens, 12);
    assert.equal(cp.loop.review.rounds.length, 1);
    assert.equal(typeof cp.loop.unitSummaries, "object");
    assert.equal("known" in cp.loop, false, "an audit's findings are rows; the checkpoint does not copy them");
    assert.equal(stopped.ctx.memory.checkpoints.latestResumableRunId("audit"), out.runId);
  } finally { stopped.cleanup(); }

  const finished = await auditFixture();
  const complete = auditFactory(async (tools, prompt) => {
    for (const file of ownedFromPrompt(prompt)) await tools("read_code").execute({ path: file });
    await tools("finish_round").execute({ summary: "covered", nextFocus: [], needsMoreRounds: false });
  });
  try {
    const out = await auditIssues({ ...finished.ctx, factory: complete });
    assert.equal(out.incomplete, false);
    const row = checkpoint(finished.ctx, out.runId);
    assert.equal(row.resumable, false);
    assert.equal(row.checkpoint.stoppedBecause, "audit discovery complete");
    assert.equal(finished.ctx.memory.checkpoints.latestResumableRunId("audit"), null);
  } finally { finished.cleanup(); }
});
