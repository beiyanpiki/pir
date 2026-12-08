import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTempGitRepo } from "../fixtures/helpers.js";
import { createAppContext } from "../../dist/app/context.js";
import { auditIssues, findIssues } from "../../dist/core/supervisor.js";
import { hasRunEventListeners, onRunEvent } from "../../dist/observability/run-events.js";

/**
 * ADR 0028: a retry inside a review session reaches the caller's progress channel — the CLI's
 * `• …` line, a serve job's log — and, while someone watches live, the run-event bus; and a
 * retrying session is not cut short by a wall-clock budget. The sessions are scripted: each
 * replays the SDK's retry events through the tap a real session uses (`SessionConfig.onEvent`),
 * which is where the real ones were shown to arrive in tests/unit/session-retry-lines.test.js.
 */

const RATE_LIMIT = '429 {"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}';
/** The waits of the shipped policy, as the SDK reports them on auto_retry_start. */
const WAITS = [10_000, 20_000, 40_000, 60_000, 60_000];
const scheduled = (attempt) => ({ type: "auto_retry_start", attempt, maxAttempts: 5, delayMs: WAITS[attempt - 1], errorMessage: RATE_LIMIT });
const recovered = (attempt) => ({ type: "auto_retry_end", success: true, attempt });
const gaveUp = (attempt) => ({ type: "auto_retry_end", success: false, attempt, finalError: RATE_LIMIT });
const line = (attempt, subject, kind) => `${subject} in ${kind} session failed; retry ${attempt} of 5 in ${WAITS[attempt - 1] / 1000}s: ${RATE_LIMIT}`;
const reviewerLine = (attempt) => line(attempt, "model request", "reviewer");
const verifierLine = (attempt) => line(attempt, "model request", "verifier");

/** Progress lines about retries, in order; a run reports plenty of other info lines. */
const retryLines = (messages) => messages.filter((message) => /^(model request|reviewer session|verifier session)/.test(message));

/** A session factory whose sessions replay SDK events, then run a script. */
function replayingFactory({ reviewer, verifier }) {
  return {
    async createSession(config) {
      const role = config.systemRole === "code reviewer" ? reviewer : verifier;
      return {
        async prompt(text) {
          const tool = (name) => config.tools.find((candidate) => candidate.name === name);
          for (const event of role.events) {
            config.onEvent?.(event);
            await role.afterEvent?.(event);
          }
          // A session whose retries ran out settles without another tool call, as the SDK's does.
          if (!role.error) await role.script(tool, text);
        },
        getLastAssistantText: () => "",
        // The SDK resolves such a turn instead of rejecting it, and leaves the error on the message.
        getLastAssistantError: () => role.error,
        dispose() {},
      };
    },
  };
}

function setupChangeRepo() {
  // Not a `pir-session-` prefix: session-factory.test.js lists the shared temp directory for that
  // prefix and compares the entries across a session, and test files run in parallel.
  const repo = createTempGitRepo("pir-retry-");
  repo.write("src/pay.ts", "export function retry(): void {}\n");
  repo.commit("init");
  repo.write("src/pay.ts", "export function retry(): void { consumeQuota(); }\n");
  repo.commit("introduce bug");
  return repo;
}

// The reviewer pages the diff's raw hunk, so the change is covered and no coverage pass follows (ADR 0025).
async function readTheHunk(tool) {
  await tool("get_change").execute({ path: "src/pay.ts", hunkIndex: 0 });
}

async function recordCandidate(tool) {
  await readTheHunk(tool);
  await tool("record_candidate").execute({
    title: "retry quota consumed without remote attempt",
    claim: "quota vanishes", trigger: "gateway exception before charge",
    category: "correctness", severity: "P1",
    featureKey: "payment-retry", entityKey: "PaymentService.retry",
    anchors: [{ path: "src/pay.ts", startLine: 1 }],
    evidence: [{ kind: "code", path: "src/pay.ts", startLine: 1, excerpt: "consumeQuota()" }],
  });
  await tool("finish_round").execute({ summary: "checked", nextFocus: [], needsMoreRounds: false });
}

test("findIssues: session retries reach the progress channel and the live bus, once each", async () => {
  const repo = setupChangeRepo();
  const progress = [];
  const events = [];
  const unsubscribe = onRunEvent((event) => events.push(event));
  try {
    const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
    const factory = replayingFactory({
      // The reviewer's model call failed twice and then recovered; the verifier's ran out of retries.
      reviewer: { events: [scheduled(1), scheduled(2), recovered(2)], script: recordCandidate },
      verifier: { events: [scheduled(1), gaveUp(1)], error: RATE_LIMIT, script: async () => {} },
    });
    const outcome = await findIssues({
      repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
      options: { model: "fake/model" },
      onProgress: (event) => progress.push(event),
    });

    const expected = [
      reviewerLine(1), reviewerLine(2),
      verifierLine(1), `verifier session gave up after 1 retry: ${RATE_LIMIT}`,
    ];
    // What the CLI prints (and a serve job logs): one line per retry, one for giving up, none for the recovery.
    const reported = progress.filter((event) => retryLines([event.message]).length > 0);
    assert.deepEqual(reported.map((event) => event.message), expected);
    assert.ok(reported.every((event) => event.type === "info"), "a retry is an info line, like compaction");
    // What the live view gets: the same lines as progress events, each exactly once — the supervisor's
    // own progress fan-out does not emit them a second time.
    const live = events.filter((event) => event.kind === "progress").map((event) => event.message);
    assert.deepEqual(retryLines(live), expected);
    // Both channels report while the review is under way: after the run started and its first round
    // opened, before the round is summed up and the run ends.
    const kinds = events.map((event) => event.kind);
    const firstLive = events.findIndex((event) => event.kind === "progress" && retryLines([event.message]).length > 0);
    assert.ok(kinds.indexOf("run-start") < firstLive && firstLive < kinds.lastIndexOf("run-end"));
    assert.ok(progress.findIndex((event) => event.type === "round-start") < progress.indexOf(reported[0]));
    assert.ok(progress.indexOf(reported.at(-1)) < progress.findIndex((event) => event.type === "round-end"));
    assert.equal(outcome.runId, events.find((event) => event.kind === "run-end").runId, "the run ran to its end");
  } finally {
    unsubscribe();
    repo.cleanup();
  }
});

test("findIssues: a local run with nobody watching live still gets the retry line", async () => {
  const repo = setupChangeRepo();
  const progress = [];
  try {
    assert.equal(hasRunEventListeners(), false);
    const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
    const factory = replayingFactory({
      reviewer: { events: [scheduled(3), gaveUp(3)], error: RATE_LIMIT },
    });
    await assert.rejects(findIssues({
      repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
      options: { model: "fake/model" },
      onProgress: (event) => progress.push(event),
    }), /reviewer session failed/);
    // The lines precede the failure, so the user knows why the review stopped.
    assert.deepEqual(retryLines(progress.map((event) => event.message)), [
      reviewerLine(3), `reviewer session gave up after 3 retries: ${RATE_LIMIT}`,
    ]);
  } finally {
    repo.cleanup();
  }
});

test("findIssues: a session retrying when the wall clock expires runs to its end, so the run overshoots", async () => {
  const repo = setupChangeRepo();
  // The clock is moved by hand, by each wait of the shipped schedule, so the budget expires during
  // the session's retries on every machine; the real waits would keep the test for minutes.
  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  const progress = [];
  const events = [];
  const unsubscribe = onRunEvent((event) => events.push(event));
  try {
    const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
    const factory = replayingFactory({
      reviewer: {
        events: [...[1, 2, 3, 4, 5].map(scheduled), recovered(5)],
        afterEvent: (event) => { if (event.type === "auto_retry_start") offsetMs += event.delayMs; },
        script: recordCandidate,
      },
    });
    const outcome = await findIssues({
      repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
      options: { model: "fake/model", maxWallClockMs: 60_000 },
      onProgress: (event) => progress.push(event),
    });
    // The 60-second budget runs out during the third wait. The session is not cut short there: it
    // sits out all five retries, recovers, and finishes its round, reporting every retry.
    assert.deepEqual(retryLines(progress.map((event) => event.message)), [1, 2, 3, 4, 5].map(reviewerLine));
    assert.equal(outcome.pendingCandidates, 1, "the reviewer recorded its candidate after its retries");
    // Only then is the budget checked: nothing more is admitted, and the stop names the wall clock
    // with the time actually spent — 190 seconds of waits against a 60-second budget.
    assert.equal(events.filter((event) => event.kind === "session-start" && event.sessionKind === "verifier").length, 0, "no verifier was admitted");
    assert.match(outcome.stoppedBecause, /^wall-clock budget exhausted \((\d+)s\)$/);
    assert.ok(Number(/\((\d+)s\)$/.exec(outcome.stoppedBecause)[1]) >= 190, outcome.stoppedBecause);
    assert.deepEqual(outcome.budgetStop, { kind: "wall-clock", reason: outcome.stoppedBecause });
  } finally {
    Date.now = realNow;
    unsubscribe();
    repo.cleanup();
  }
});

test("auditIssues: audit sessions report their retries the same way", async () => {
  const repo = createTempGitRepo("pir-audit-retry-");
  repo.write("src/a/util.ts", "export const id = (x) => x;\n");
  repo.write("src/b/calc.ts", "export const add = (a, b) => a + b;\n");
  repo.commit("code");
  const progress = [];
  const events = [];
  const unsubscribe = onRunEvent((event) => events.push(event));
  try {
    const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "memory.sqlite") });
    const factory = replayingFactory({
      reviewer: {
        events: [scheduled(1), recovered(1)],
        // Read both files, so whichever unit the session owns is covered and no retry of the unit follows.
        script: async (tool) => {
          for (const file of ["src/a/util.ts", "src/b/calc.ts"]) await tool("read_code").execute({ path: file });
          await tool("finish_round").execute({ summary: "covered", nextFocus: [], needsMoreRounds: false });
        },
      },
    });
    await auditIssues({ ...ctx, factory, onProgress: (event) => progress.push(event) });
    const sessions = events.filter((event) => event.kind === "session-start" && event.sessionKind === "reviewer").length;
    assert.ok(sessions >= 1, "the reviewer ran");
    assert.deepEqual(retryLines(progress.map((event) => event.message)), Array.from({ length: sessions }, () => reviewerLine(1)));
    assert.deepEqual(retryLines(events.filter((event) => event.kind === "progress").map((event) => event.message)), Array.from({ length: sessions }, () => reviewerLine(1)));
  } finally {
    unsubscribe();
    repo.cleanup();
  }
});
