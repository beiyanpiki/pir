import { test } from "node:test";
import assert from "node:assert/strict";
import { ReviewerRoundError } from "../../dist/agents/reviewer.js";
import { Budget } from "../../dist/core/budget.js";
import {
  ANGLE_FANOUT_FAILURE_LABEL,
  SLICE_FANOUT_FAILURE_LABEL,
  buildFanoutIdMap,
  fanoutSessionCandidates,
  foldFanoutIdMaps,
  mergeFanoutFailures,
  reassignFanoutDisplayIds,
  runFanoutRound,
  settleFailedFanoutSession,
  settleFanoutSession,
} from "../../dist/core/fanout.js";
import { deduplicateCandidates } from "../../dist/findings/dedup.js";
import { buildIdentity } from "../../dist/findings/identity.js";

/**
 * Model-free coverage of the supervisor-side fan-out machinery (ADR 0003
 * decision 1): the bounded worker pool, the per-session budget charge with
 * coverage replay, displayId reassignment, transcript id maps with transitive
 * survivor folding, and the single-error failure merge. The loop-level
 * contracts built on it (prompts, refs, recovery persistence) stay covered by
 * the scripted-session tests in tests/integration/supervisor.test.js.
 */

const usage = (over = {}) => ({
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
  cost: 0, durationMs: 0, toolCalls: 0, repeatedToolCalls: 0, ...over,
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets every pending promise job run (a freed worker claims its next spec) before the test asserts on dispatch order. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function candidate(severity, displayId, claim = "quota consumed without attempt", category = "correctness") {
  return {
    displayId,
    title: claim.slice(0, 40),
    claim,
    trigger: "gateway exception",
    category,
    severity,
    entityKey: "Pay.retry",
    anchors: [],
    evidence: [],
    round: 1,
    identity: buildIdentity({ featureKey: "pay", entityKey: "Pay.retry", category, claim, trigger: "gateway exception" }),
  };
}

test("runFanoutRound: dispatches in requested order, never more than `concurrency` at once, and settles in requested order", async () => {
  const ids = ["a", "b", "c", "d", "e"];
  const gates = new Map(ids.map((id) => [id, deferred()]));
  const started = [];
  let inFlight = 0;
  let peak = 0;
  const specs = ids.map((id) => ({
    id,
    run: () => {
      started.push(id);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return gates.get(id).promise.then((value) => {
        inFlight -= 1;
        return `${id}=${value}`;
      });
    },
  }));
  const round = runFanoutRound(specs, 2);
  // The first `concurrency` specs start synchronously; nothing else starts until a worker frees.
  assert.deepEqual(started, ["a", "b"]);
  gates.get("a").resolve(1);
  await flush();
  assert.deepEqual(started, ["a", "b", "c"], "the worker that finished a takes the next undispatched index");
  gates.get("b").resolve(2);
  await flush();
  assert.deepEqual(started, ["a", "b", "c", "d"]);
  // Settle the rest out of requested order: dispatch still walks the indices,
  // and the results do not follow completion order.
  gates.get("e").resolve(5);
  gates.get("d").resolve(4);
  gates.get("c").resolve(3);
  const settled = await round;
  assert.deepEqual(started, ids, "every spec runs exactly once, in requested order");
  assert.equal(peak, 2, "the concurrency cap holds however the gates land");
  assert.deepEqual(settled, ids.map((id, index) => ({ id, ok: `${id}=${index + 1}` })));
});

test("runFanoutRound: a cap above the spec count starts every spec at once; an empty round settles to an empty result", async () => {
  const started = [];
  const specs = ["a", "b", "c"].map((id) => ({
    id,
    run: async () => {
      started.push(id);
      return id;
    },
  }));
  const round = runFanoutRound(specs, 8);
  assert.deepEqual(started, ["a", "b", "c"], "one worker per spec when the cap allows it");
  assert.deepEqual(await round, [{ id: "a", ok: "a" }, { id: "b", ok: "b" }, { id: "c", ok: "c" }]);
  assert.deepEqual(await runFanoutRound([], 4), []);
});

test("runFanoutRound: an unusable cap (0, negative, NaN) runs the specs serially instead of stranding them", async () => {
  for (const cap of [0, -3, Number.NaN]) {
    const started = [];
    let inFlight = 0;
    let peak = 0;
    const specs = ["a", "b", "c"].map((id) => ({
      id,
      run: async () => {
        started.push(id);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await flush();
        inFlight -= 1;
        return id;
      },
    }));
    const settled = await runFanoutRound(specs, cap);
    assert.deepEqual(settled, [{ id: "a", ok: "a" }, { id: "b", ok: "b" }, { id: "c", ok: "c" }], `cap ${cap}: every spec settles, none left as a hole`);
    assert.deepEqual(started, ["a", "b", "c"]);
    assert.equal(peak, 1, `cap ${cap}: one worker at a time`);
  }
});

test("runFanoutRound: a failing spec settles as `err` and frees its worker — siblings still run and the round resolves", async () => {
  const rejected = new Error("provider exploded");
  const sync = new TypeError("run threw before returning a promise");
  const started = [];
  const spec = (id, run) => ({ id, run: () => { started.push(id); return run(); } });
  // Serial pool (cap 1): the worker that hits each failure must carry on to the next spec.
  const settled = await runFanoutRound([
    spec("first", async () => "ok-1"),
    spec("rejected", () => Promise.reject(rejected)),
    spec("sync-throw", () => {
      throw sync;
    }),
    spec("last", async () => "ok-4"),
  ], 1);
  assert.deepEqual(started, ["first", "rejected", "sync-throw", "last"], "no spec is skipped after a failure");
  assert.deepEqual(settled, [
    { id: "first", ok: "ok-1" },
    { id: "rejected", err: rejected },
    { id: "sync-throw", err: sync },
    { id: "last", ok: "ok-4" },
  ], "the thrown value is kept as-is and the outcomes stay in requested order");
  // The caller's split: completed vs failed, each in requested order.
  const oks = settled.filter((it) => "ok" in it);
  const errs = settled.filter((it) => "err" in it);
  assert.deepEqual(oks.map((it) => it.id), ["first", "last"]);
  assert.deepEqual(errs.map((it) => it.id), ["rejected", "sync-throw"]);
});

test("settleFanoutSession: replays hunks, then reads, then charges the session — reviewer role, every prompt-side fallback text", () => {
  const calls = [];
  const measured = usage({ inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30, outputTokens: 500, totalTokens: 560 });
  settleFanoutSession(
    {
      usage: measured,
      coverageEvidence: {
        hunks: [{ path: "src/a.ts", hunkIndex: 0 }, { path: "src/a.ts", hunkIndex: 2 }],
        reads: [{ path: "src/b.ts", range: { startLine: 3, endLine: null } }],
      },
      assistantText: "answer",
      summary: "done",
    },
    { chargeSession: (...args) => calls.push(args) },
    {
      recordHunk: (path, hunkIndex) => calls.push(["hunk", path, hunkIndex]),
      recordRead: (path, range) => calls.push(["read", path, range]),
    },
    "memory pack", "language guidance", undefined, "rules section",
  );
  assert.deepEqual(calls, [
    ["hunk", "src/a.ts", 0],
    ["hunk", "src/a.ts", 2],
    ["read", "src/b.ts", { startLine: 3, endLine: null }],
    [measured, "reviewer", "memory pack", "language guidance", undefined, "rules section", "answer", "done"],
  ], "evidence lands in recording order ahead of the charge; the session's own texts close the fallback list");
});

test("settleFanoutSession: measured usage is attributed to the reviewer role; a usage-less session is estimated from the fallback texts (F-7/F-9)", () => {
  const noopCoverage = { recordHunk() {}, recordRead() {} };
  const measured = new Budget({ maxRounds: 2 });
  settleFanoutSession(
    { usage: usage({ inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30, outputTokens: 500, totalTokens: 560 }), assistantText: "answer", summary: "done" },
    measured, noopCoverage, "memory pack",
  );
  assert.equal(measured.reviewerInputTokens, 60, "prompt-side spend sums uncached input + cache reads + cache writes");
  assert.equal(measured.tokenEstimate, 560);
  assert.equal(measured.verifierInputTokens, 0);
  const estimate = new Budget({ maxRounds: 2 });
  settleFanoutSession({ assistantText: "x".repeat(40), summary: "y".repeat(8) }, estimate, noopCoverage, "m".repeat(40), undefined, "r".repeat(12));
  assert.equal(estimate.reviewerInputTokens, 25, "(40 + 8 + 40 + 12) chars / 4, all attributed to the reviewer role");
  assert.equal(estimate.tokenEstimate, 25);
  assert.equal(estimate.usageComplete, false, "an estimate is flagged as unmeasured");
});

test("reassignFanoutDisplayIds: unique F-<round><seq> ids, most severe first and stable within a severity; returns the ids carried before", () => {
  // Two parallel sessions collided on F-101/F-102; the fifth candidate carries no runtime id.
  const a = candidate("P1", "F-101");
  const b = candidate("P0", "F-101");
  const c = candidate("P2", "F-102");
  const d = candidate("P0", "F-102");
  const bare = candidate("P3", undefined);
  const oldIds = reassignFanoutDisplayIds([a, b, c, d, bare], 1);
  assert.deepEqual([a, b, c, d, bare].map((it) => it.displayId), ["F-103", "F-101", "F-104", "F-102", "F-105"]);
  assert.deepEqual([...oldIds], [[a, "F-101"], [b, "F-101"], [c, "F-102"], [d, "F-102"]], "keyed by candidate object, holding only pre-existing runtime ids");
  assert.equal(oldIds.has(bare), false);
  // The round is part of the id.
  const later = [candidate("P2", "F-1201"), candidate("P1", "F-1201")];
  reassignFanoutDisplayIds(later, 12);
  assert.deepEqual(later.map((it) => it.displayId), ["F-1202", "F-1201"]);
});

test("buildFanoutIdMap: each id-bearing candidate's pre-reassignment runtime id → its reassigned id, in session order", () => {
  const a = candidate("P1", "F-101");
  const b = candidate("P0", "F-101");
  const bare = candidate("P2", undefined);
  const oldIds = reassignFanoutDisplayIds([a, b, bare], 1);
  assert.deepEqual(buildFanoutIdMap([a, bare], oldIds), [{ from: "F-101", to: "F-102" }], "colliding runtime ids stay distinguishable per session");
  assert.deepEqual(buildFanoutIdMap([b], oldIds), [{ from: "F-101", to: "F-101" }]);
  assert.deepEqual(buildFanoutIdMap([], oldIds), [], "a session that contributed nothing has no map");
});

test("fanoutSessionCandidates: a completed session's candidates, a failed session's recovered ones, nothing for a non-reviewer failure (dogfood F-138)", () => {
  const recorded = [candidate("P1", "F-101")];
  const ok = { id: "ok", ok: { candidates: recorded } };
  const failed = { id: "failed", err: new ReviewerRoundError(new Error("reviewer did not call finish_round; round incomplete"), recorded) };
  const crashed = { id: "crashed", err: new Error("session factory exploded") };
  assert.equal(fanoutSessionCandidates(ok), recorded);
  assert.deepEqual(fanoutSessionCandidates(failed), recorded, "a session that failed after recording still owns its candidates");
  assert.deepEqual(fanoutSessionCandidates(crashed), []);
});

// Claim wordings with tuned Jaccard similarity: B and C each sit above the
// near-duplicate threshold against A's wording while falling below it against
// each other, so C's collapse chain runs through A — the representative the
// more severe B displaces.
const CHAIN_WORDS = "alpha beta gamma delta epsilon zeta eta";
const chainClaimA = CHAIN_WORDS;
const chainClaimB = `${CHAIN_WORDS} theta`;
const chainClaimC = `${CHAIN_WORDS} iota`;

/** Attaches base id maps the way the supervisor does: only a non-empty map lands on the ref. */
function withBaseIdMaps(sessions, oldIds) {
  for (const session of sessions) {
    const idMap = buildFanoutIdMap(session.candidates, oldIds);
    if (idMap.length > 0) session.ref.idMap = idMap;
  }
  return sessions;
}

test("foldFanoutIdMaps: a collapse chain resolves transitively onto the final survivor (dogfood F-137, F-139)", () => {
  // correctness filed A (P2) and its paraphrase C; security filed the P0 B that displaces A.
  const a = candidate("P2", "F-101", chainClaimA);
  const c = candidate("P2", "F-102", chainClaimC);
  const b = candidate("P0", "F-101", chainClaimB);
  const allCandidates = [a, c, b];
  const oldIds = reassignFanoutDisplayIds(allCandidates, 1);
  const correctness = { ref: {}, candidates: [a, c] };
  const security = { ref: {}, candidates: [b] };
  withBaseIdMaps([correctness, security], oldIds);
  assert.deepEqual(correctness.ref.idMap, [{ from: "F-101", to: "F-102" }, { from: "F-102", to: "F-103" }], "base maps point at each candidate's own reassigned id");
  assert.deepEqual(security.ref.idMap, [{ from: "F-101", to: "F-101" }]);
  const { fresh, duplicates } = deduplicateCandidates(allCandidates, [], { crossAngle: true });
  foldFanoutIdMaps([correctness, security], duplicates, allCandidates, oldIds);
  assert.deepEqual(fresh, [b], "the more severe occurrence survives the collapse (dogfood F-135)");
  assert.deepEqual(correctness.ref.idMap, [{ from: "F-101", to: "F-101" }, { from: "F-102", to: "F-101" }], "A's entry — and C's, whose chain runs through the displaced A — both land on B");
  assert.deepEqual(security.ref.idMap, [{ from: "F-101", to: "F-101" }], "the survivor keeps mapping to itself");
});

test("foldFanoutIdMaps: folds a failed session's ref too, leaves non-collapsed entries alone, and skips sessions without a map (dogfood F-147)", () => {
  // correctness filed A (P1); security filed the same defect as a P2 and then failed the round.
  const a = candidate("P1", "F-101", chainClaimA);
  const dup = candidate("P2", "F-101", chainClaimA, "security");
  const lone = candidate("P3", "F-102");
  const allCandidates = [a, dup, lone];
  const oldIds = reassignFanoutDisplayIds(allCandidates, 1);
  const correctness = { ref: {}, candidates: [a] };
  const security = { ref: {}, candidates: [dup, lone] };
  const mapless = { ref: {}, candidates: [] };
  const refless = { candidates: [a] };
  withBaseIdMaps([correctness, security], oldIds);
  const { duplicates } = deduplicateCandidates(allCandidates, [], { crossAngle: true });
  assert.deepEqual(duplicates.map(({ candidate, of }) => [candidate, of]), [[dup, a]]);
  foldFanoutIdMaps([correctness, security, mapless, refless], duplicates, allCandidates, oldIds);
  assert.deepEqual(correctness.ref.idMap, [{ from: "F-101", to: "F-101" }], "the survivor's entry is untouched");
  assert.deepEqual(security.ref.idMap, [{ from: "F-101", to: "F-101" }, { from: "F-102", to: "F-103" }], "the collapsed duplicate lands on the survivor it is persisted under; the unrelated candidate keeps its own id");
  assert.equal(mapless.ref.idMap, undefined, "no map is invented for a session that never had one");
});

test("foldFanoutIdMaps: a survivor cycle terminates on the candidate the walk revisits", { timeout: 5000 }, () => {
  const x = candidate("P1", "F-101");
  const y = candidate("P2", "F-102");
  const allCandidates = [x, y];
  const oldIds = reassignFanoutDisplayIds(allCandidates, 1);
  const session = withBaseIdMaps([{ ref: {}, candidates: allCandidates }], oldIds)[0];
  assert.deepEqual(session.ref.idMap, [{ from: "F-101", to: "F-101" }, { from: "F-102", to: "F-102" }]);
  foldFanoutIdMaps([session], [{ candidate: x, of: y }, { candidate: y, of: x }], allCandidates, oldIds);
  // x → y → x stops when it revisits x; y likewise lands back on y: neither entry moves.
  assert.deepEqual(session.ref.idMap, [{ from: "F-101", to: "F-101" }, { from: "F-102", to: "F-102" }]);
});

test("mergeFanoutFailures: names every failed id, sums only their measured usage, and collects only their evidence (F-128, F-131, F-133, F-140)", () => {
  const failedA = new ReviewerRoundError(
    new Error("provider exploded"), [],
    usage({ inputTokens: 100, outputTokens: 50, totalTokens: 150, cost: 0.5, durationMs: 10, toolCalls: 2 }),
    { hunks: [{ path: "a.ts", hunkIndex: 0 }], reads: [] },
  );
  const failedB = new ReviewerRoundError(
    new Error("reviewer did not call finish_round; round incomplete"), [],
    usage({ inputTokens: 300, outputTokens: 100, totalTokens: 400, cost: 1.5, durationMs: 15, toolCalls: 3, repeatedToolCalls: 1 }),
    { hunks: [{ path: "a.ts", hunkIndex: 1 }], reads: [{ path: "b.ts", range: { startLine: 1, endLine: 5 } }] },
  );
  const notARoundError = new TypeError("session factory exploded");
  const recovered = [candidate("P1", "F-101")];
  const error = mergeFanoutFailures([{ id: "correctness", err: failedA }, { id: "security", err: failedB }, { id: "contracts", err: notARoundError }], recovered);
  assert.ok(error instanceof ReviewerRoundError);
  assert.equal(error.message, "angle fan-out failures: [correctness] provider exploded; [security] reviewer did not call finish_round; round incomplete; [contracts] session factory exploded", "every failed id is named, not just the first (F-131)");
  assert.equal(error.crossAngle, true, "recovery dedups the merged candidates with the cross-angle relaxation (F-140)");
  assert.deepEqual(error.candidates, recovered, "carries every recovered candidate");
  assert.notEqual(error.candidates, recovered, "as a copy, like a single session's error");
  assert.deepEqual(error.usage, usage({ inputTokens: 400, outputTokens: 150, totalTokens: 550, cost: 2, durationMs: 25, toolCalls: 5, repeatedToolCalls: 1 }), "failed sessions' measured usage only");
  assert.deepEqual(error.coverageEvidence, { hunks: [{ path: "a.ts", hunkIndex: 0 }, { path: "a.ts", hunkIndex: 1 }], reads: [{ path: "b.ts", range: { startLine: 1, endLine: 5 } }] }, "failed sessions' evidence only, in failed-session order");
});

test("mergeFanoutFailures: a lone failure keeps its own cause; unmeasured failures add no usage; non-Error throwables are stringified", () => {
  const cause = new Error("provider exploded");
  const lone = new ReviewerRoundError(cause, [candidate("P1", "F-101")], usage({ inputTokens: 300, totalTokens: 300 }));
  const single = mergeFanoutFailures([{ id: "security", err: lone }], lone.candidates);
  assert.equal(single.message, "provider exploded", "no wrapper message around a single failure");
  assert.equal(single.cause, lone, "the session's own error stays the cause");
  assert.equal(single.crossAngle, true);
  assert.deepEqual(single.usage, usage({ inputTokens: 300, totalTokens: 300 }));
  // A failed session that reported no usage contributes nothing to the sum.
  const partial = mergeFanoutFailures([{ id: "a", err: lone }, { id: "b", err: new Error("no usage here") }], []);
  assert.deepEqual(partial.usage, usage({ inputTokens: 300, totalTokens: 300 }));
  // An entirely unmeasured fan-out carries no usage record at all, so the catch block's charge is a no-op.
  const unmeasured = mergeFanoutFailures([{ id: "a", err: new Error("x") }, { id: "b", err: new ReviewerRoundError(new Error("y"), []) }], []);
  assert.equal(unmeasured.usage, undefined);
  assert.equal(mergeFanoutFailures([{ id: "a", err: "raw failure" }, { id: "b", err: 42 }], []).message, "angle fan-out failures: [a] raw failure; [b] 42");
  // Nothing to merge is a caller bug, refused loudly rather than failed as a run with an error naming no id.
  assert.throws(() => mergeFanoutFailures([], []), /mergeFanoutFailures: no failed session to merge/);
});

test("a failed fan-out charges its completed sessions exactly once and merges only the failed ones (dogfood F-128, F-133)", async () => {
  const settled = await runFanoutRound([
    {
      id: "correctness",
      run: async () => ({
        usage: usage({ inputTokens: 550, totalTokens: 550 }),
        coverageEvidence: { hunks: [{ path: "ok.ts", hunkIndex: 0 }], reads: [] },
        assistantText: "ok",
        summary: "ok angle",
      }),
    },
    {
      id: "security",
      run: () => Promise.reject(new ReviewerRoundError(
        new Error("reviewer did not call finish_round; round incomplete"),
        [candidate("P0", "F-101")],
        usage({ inputTokens: 250, outputTokens: 50, totalTokens: 300 }),
        { hunks: [{ path: "failed.ts", hunkIndex: 1 }], reads: [] },
      )),
    },
  ], 4);
  const oks = settled.filter((it) => "ok" in it);
  const errs = settled.filter((it) => "err" in it);
  const replayed = [];
  const coverage = { recordHunk: (path, hunkIndex) => replayed.push([path, hunkIndex]), recordRead() {} };
  const budget = new Budget({ maxRounds: 2 });
  for (const { ok } of oks) settleFanoutSession(ok, budget, coverage, "memory pack");
  const error = mergeFanoutFailures(errs, fanoutSessionCandidates(errs[0]));
  assert.equal(budget.usage.totalTokens, 550, "the completed session's usage is charged here, exactly once");
  assert.deepEqual(replayed, [["ok.ts", 0]], "the completed session's evidence is in the ledger");
  assert.equal(error.usage.totalTokens, 300, "the error carries only the failed session's usage — what the catch block charges");
  assert.deepEqual(error.coverageEvidence.hunks, [{ path: "failed.ts", hunkIndex: 1 }], "and only the failed session's evidence, for the catch-block replay");
  assert.deepEqual(error.candidates.map((it) => it.displayId), ["F-101"], "the failed session's recovered candidate rides along");
});

test("settleFailedFanoutSession replays a failed session's head reads and the hunks it paged itself, never the hunks its prompt delivered, and charges its measured usage once (ADR 0027, dogfood F-122, F-242)", () => {
  const replayed = { hunks: [], reads: [] };
  const coverage = {
    recordHunk: (path, hunkIndex, lines) => replayed.hunks.push([path, hunkIndex, lines]),
    recordRead: (path, range) => replayed.reads.push([path, range.startLine, range.endLine]),
  };
  const budget = new Budget({ maxRounds: 1 });
  const failed = new ReviewerRoundError(
    new Error("reviewer did not call finish_round; round incomplete"),
    [candidate("P1", "F-101")],
    usage({ inputTokens: 300, totalTokens: 300, toolCalls: 4 }),
    {
      // Entries without `lines` are hunks the session paged with get_change — one of its own, and another slice's read as context; entries with `lines` are the ones its prompt delivered, a part of one and a whole one of no lines at all.
      hunks: [{ path: "owned.ts", hunkIndex: 1, lines: 120 }, { path: "owned.ts", hunkIndex: 0 }, { path: "context.ts", hunkIndex: 3 }, { path: "empty.ts", hunkIndex: 0, lines: 0 }],
      reads: [{ path: "owned.ts", range: { startLine: 1, endLine: 40 } }, { path: "context.ts", range: { startLine: 10, endLine: null } }],
    },
  );
  settleFailedFanoutSession(failed, budget, coverage, "memory pack", "slice section", "reviewer did not call finish_round; round incomplete");
  // The diff a slice delivered in its prompt is not replayed — in part, whole, or with no line to its name — because that review did not complete; a retry or a pass delivers those hunks again. What the session paged itself is its own deliberate work, and nothing delivers it again on its behalf: it stands, whole, as any page does.
  assert.deepEqual(replayed.hunks, [["owned.ts", 0, undefined], ["context.ts", 3, undefined]]);
  assert.deepEqual(replayed.reads, [["owned.ts", 1, 40], ["context.ts", 10, null]], "the session's own reads stand, in its order");
  assert.equal(budget.usage.totalTokens, 300, "measured usage is charged, exactly once");
  assert.equal(budget.usage.toolCalls, 4);
  assert.equal(budget.tokenEstimate, 300, "nothing is estimated on top of a measured charge");
  assert.equal(budget.usageComplete, true);
  assert.equal(budget.reviewerInputTokens, 300, "attributed to the reviewer role");
});

test("settleFailedFanoutSession estimates an unmeasured session from its fallback texts, and settles a failure that is not a reviewer round's from its message alone", () => {
  const coverage = { recordHunk() { assert.fail("no hunk may be replayed"); }, recordRead() { assert.fail("no read to replay"); } };
  // A reviewer round's error without usage: the fallback texts are what its prompt carried.
  const unmeasured = new Budget({ maxRounds: 1 });
  const message = "provider exploded";
  settleFailedFanoutSession(new ReviewerRoundError(new Error(message), []), unmeasured, coverage, "memory pack".padEnd(400, "."), "slice section".padEnd(200, "."));
  assert.equal(unmeasured.usage, undefined, "an estimate is not a measurement");
  assert.equal(unmeasured.usageComplete, false);
  assert.equal(unmeasured.tokenEstimate, 150, "400 + 200 characters at four to a token");
  assert.equal(unmeasured.reviewerInputTokens, 150);
  // The helper adds nothing of its own: with no fallback text a failed session charges nothing but still marks the run's usage as incomplete.
  const silent = new Budget({ maxRounds: 1 });
  settleFailedFanoutSession(new ReviewerRoundError(new Error(message), []), silent, coverage);
  assert.equal(silent.tokenEstimate, 0);
  assert.equal(silent.usageComplete, false);
  // A session that was never created carries neither reads nor usage; handed its message as the fallback, it charges that and nothing more — so the run's estimate does not forget the session existed.
  const bare = new Budget({ maxRounds: 1 });
  settleFailedFanoutSession(new TypeError("session factory exploded"), bare, coverage, "session factory exploded");
  assert.equal(bare.tokenEstimate, Math.ceil("session factory exploded".length / 4));
  assert.equal(bare.reviewerInputTokens, Math.ceil("session factory exploded".length / 4));
  assert.equal(bare.usageComplete, false);
});

test("mergeFanoutFailures: a label names the fan-out that failed; `settled` strips usage and evidence and marks the error (ADR 0027)", () => {
  const measured = (total) => new ReviewerRoundError(new Error("reviewer did not call finish_round; round incomplete"), [candidate("P1", "F-101")], usage({ inputTokens: total, totalTokens: total }), { hunks: [{ path: "a.ts", hunkIndex: 0 }], reads: [{ path: "a.ts", range: { startLine: 1, endLine: 5 } }] });
  const failed = [{ id: "slice 1", err: measured(100) }, { id: "slice 2", err: measured(250) }];
  // Without options the merge is the angle fan-out's, unchanged.
  const legacy = mergeFanoutFailures(failed, []);
  assert.equal(legacy.message, `${ANGLE_FANOUT_FAILURE_LABEL}: [slice 1] reviewer did not call finish_round; round incomplete; [slice 2] reviewer did not call finish_round; round incomplete`);
  assert.equal(legacy.settled, false);
  assert.equal(legacy.usage.totalTokens, 350);
  assert.deepEqual(legacy.coverageEvidence.hunks, [{ path: "a.ts", hunkIndex: 0 }, { path: "a.ts", hunkIndex: 0 }]);
  assert.equal(ANGLE_FANOUT_FAILURE_LABEL, "angle fan-out failures");
  assert.equal(SLICE_FANOUT_FAILURE_LABEL, "slice fan-out failures");
  // The label replaces the kind in the message and nothing else.
  const labelled = mergeFanoutFailures(failed, [], { label: SLICE_FANOUT_FAILURE_LABEL });
  assert.equal(labelled.message, `slice fan-out failures: [slice 1] reviewer did not call finish_round; round incomplete; [slice 2] reviewer did not call finish_round; round incomplete`);
  assert.deepEqual(labelled.usage, legacy.usage);
  assert.deepEqual(labelled.coverageEvidence, legacy.coverageEvidence);
  // Settled: the caller already charged and replayed, so the error carries nothing the run-failure path could charge or replay again.
  const settled = mergeFanoutFailures(failed, [candidate("P1", "F-101")], { label: SLICE_FANOUT_FAILURE_LABEL, settled: true });
  assert.equal(settled.settled, true);
  assert.equal(settled.crossAngle, true, "the candidates are still merged across parallel sessions (dogfood F-140)");
  assert.equal(settled.usage, undefined);
  assert.equal(settled.coverageEvidence, undefined);
  assert.equal(settled.candidates.length, 1, "recovered candidates still ride along: the failure path persists them");
  assert.equal(settled.message, labelled.message);
  // A lone settled failure keeps its own cause, settled like the rest.
  const lone = mergeFanoutFailures([failed[0]], [], { settled: true });
  assert.equal(lone.message, "reviewer did not call finish_round; round incomplete");
  assert.equal(lone.cause, failed[0].err);
  assert.equal(lone.settled, true);
  assert.equal(lone.usage, undefined);
});
