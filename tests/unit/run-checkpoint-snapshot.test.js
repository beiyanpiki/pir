import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Budget } from "../../dist/core/budget.js";
import { ChangeCoverage } from "../../dist/core/change-coverage.js";
import { parseUnifiedDiff } from "../../dist/changes/diff.js";
import { buildIdentity } from "../../dist/core/build-identity.js";
import { captureRunIdentity, isRunCheckpoint, RUN_CHECKPOINT_SCHEMA_VERSION } from "../../dist/core/run-checkpoint.js";

const usage = (over = {}) => ({
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
  cost: 0, durationMs: 1, toolCalls: 0, repeatedToolCalls: 0, ...over,
});

const PACK = { name: "typescript", version: "1.2.0", activation: "markers", title: "TypeScript", markerFiles: [], reviewerGuidance: "", verifierGuidance: "" };

// ---------------------------------------------------------------------------
// Budget: a snapshot carries the spend, and a restored budget continues it.
// ---------------------------------------------------------------------------

test("Budget.snapshot / restore: the token spend and the measured usage carry over", () => {
  const first = new Budget({ maxRounds: 4 });
  first.chargeSession(usage({ inputTokens: 100, outputTokens: 20, totalTokens: 120, cost: 0.5, durationMs: 10, toolCalls: 3 }), "reviewer");
  first.chargeSession(usage({ inputTokens: 40, outputTokens: 10, totalTokens: 50, cost: 0.1, durationMs: 4 }), "verifier");
  first.chargeText("a session that reported no usage");
  const snapshot = first.snapshot();

  const second = Budget.restore(JSON.parse(JSON.stringify(snapshot)), { maxRounds: 6, maxTokens: 1000 });
  assert.equal(second.tokenEstimate, 170 + Math.ceil("a session that reported no usage".length / 4), "the carried spend is what the new ceiling measures against");
  assert.equal(second.inputTokenEstimate, first.inputTokenEstimate);
  assert.equal(second.reviewerInputTokens, 100);
  assert.equal(second.verifierInputTokens, 40);
  assert.deepEqual(second.usage, first.usage, "the measured usage resumes where it left off");
  assert.equal(second.usageComplete, false, "an estimate mixed in earlier stays mixed in");

  second.chargeSession(usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0.02, durationMs: 1 }), "reviewer");
  assert.equal(second.tokenEstimate, first.tokenEstimate + 2);
  assert.equal(second.usage.totalTokens, first.usage.totalTokens + 2);
  assert.equal(second.usage.cost, Math.round((first.usage.cost + 0.02) * 1e6) / 1e6);
  assert.equal(second.reviewerInputTokens, 101, "the per-role accounting continues too");
});

test("Budget.restore: the token ceiling is cumulative, the wall clock starts over", () => {
  const spent = { spentTokens: 850, spentInputTokens: 800, spentReviewerInput: 600, spentVerifierInput: 200, usage: usage({ totalTokens: 850, durationMs: 7 }), missingUsage: false, priorDurationMs: 3_600_000 };

  // A ceiling at or below the carried spend is exhausted before any session runs.
  const capped = Budget.restore(spent, { maxRounds: 20, maxTokens: 850 });
  assert.match(capped.exhausted(), /token budget exhausted \(850 tokens\)/);
  // Above it, the resumed segment has the difference to spend.
  const raised = Budget.restore(spent, { maxRounds: 20, maxTokens: 1500 });
  assert.equal(raised.exhausted(), null);

  // The wall clock measures one process: an hour of earlier segments does not end a resumed run that may run for a minute.
  const clock = Budget.restore(spent, { maxRounds: 20, maxWallClockMs: 60_000 });
  assert.equal(clock.exhausted(), null);
  assert.equal(clock.totalDurationMs >= 3_600_000, true, "the run's reported duration still counts the earlier segments");
  assert.ok(clock.elapsedMs < 60_000, "while the ceiling reads this process alone");
});

test("Budget.snapshot: nothing spent is a snapshot too", () => {
  const snapshot = new Budget({ maxRounds: 2 }).snapshot();
  assert.equal(snapshot.spentTokens, 0);
  assert.equal(snapshot.usage, null, "no session reported usage");
  assert.equal(snapshot.missingUsage, false);
  assert.equal(snapshot.priorDurationMs >= 0, true);
  const restored = Budget.restore(snapshot, { maxRounds: 2 });
  assert.equal(restored.usage, undefined);
  assert.equal(restored.usageComplete, false);
});

// ---------------------------------------------------------------------------
// Change coverage: a ledger's state survives a snapshot and JSON.
// ---------------------------------------------------------------------------

const PATCH = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@ first
 keep1
+added
 keep3
 keep4
@@ -10,2 +12,2 @@ second
-removed
+replaced
diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
--- a/src/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-gone1
-gone2
`;

function coverage() {
  return new ChangeCoverage({ files: parseUnifiedDiff(PATCH).files });
}

test("ChangeCoverage.exportState / restore: a resumed ledger plans and counts exactly as the original", () => {
  const original = coverage();
  original.recordHunk("src/a.ts", 0);                                   // paged whole
  original.recordHunk("src/gone.ts", 0, 1, 0);                         // a pass delivered its first line only
  original.markDeliveryOnly("src/a.ts", 1);
  original.recordRead("src/a.ts", { startLine: 12, endLine: null });   // an open-ended head read
  const snapshot = JSON.parse(JSON.stringify(original.exportState()));

  const restored = ChangeCoverage.restore({ files: parseUnifiedDiff(PATCH).files }, snapshot);
  assert.deepEqual(restored.counts(), original.counts());
  assert.deepEqual(restored.summary(), original.summary());
  assert.deepEqual(restored.exportState(), snapshot, "restoring is lossless");
  // What the next coverage pass would deliver is the original's decision, not a fresh ledger's.
  assert.deepEqual(
    restored.nextCoveragePass({ maxChars: 24_000, maxHunks: 40 }),
    original.nextCoveragePass({ maxChars: 24_000, maxHunks: 40 }),
  );
  // And the restored ledger keeps recording as the original would.
  restored.recordHunk("src/gone.ts", 0, 1, 1);
  original.recordHunk("src/gone.ts", 0, 1, 1);
  assert.deepEqual(restored.counts(), original.counts());
  assert.equal(restored.counts().hunksCovered, 2, "the deletion hunk is covered once its last line landed; the read covers nothing the delivery-only rule hides");
});

test("ChangeCoverage.exportState: a fresh ledger exports empty state and restores to a fresh ledger", () => {
  const snapshot = coverage().exportState();
  assert.deepEqual(snapshot, { paged: [], delivered: [], deliveryOnly: [], reads: [] });
  assert.deepEqual(ChangeCoverage.restore({ files: parseUnifiedDiff(PATCH).files }, snapshot).counts(), coverage().counts());
});

// ---------------------------------------------------------------------------
// Build identity and the run identity recorded with a checkpoint.
// ---------------------------------------------------------------------------

test("buildIdentity: the installed version and a digest of the compiled modules, read once", () => {
  const identity = buildIdentity();
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(identity.version, pkg.version);
  assert.match(identity.digest, /^[0-9a-f]{64}$/);
  assert.equal(buildIdentity(), identity, "memoized: the modules are read once per process");
  assert.deepEqual(Object.keys(identity).sort(), ["digest", "version"]);
});

test("captureRunIdentity: model precedence, thinking, and the pack labels a resume compares", async (t) => {
  const previous = process.env.PIR_MODEL;
  t.after(() => {
    if (previous === undefined) delete process.env.PIR_MODEL;
    else process.env.PIR_MODEL = previous;
  });
  delete process.env.PIR_MODEL;
  const fromFlag = captureRunIdentity({ mode: "change", base: "b", head: "h", model: "flag/model", verifierModel: "flag/verifier", plugins: [PACK], projectRulesHash: "ab12", backgroundSha256: "cd34" });
  assert.equal(fromFlag.model, "flag/model");
  assert.equal(fromFlag.verifierModel, "flag/verifier");
  assert.equal(fromFlag.base, "b");
  assert.equal(fromFlag.head, "h");
  assert.equal(fromFlag.projectRulesHash, "ab12");
  assert.equal(fromFlag.backgroundSha256, "cd34");
  assert.deepEqual(fromFlag.plugins, ["typescript@1.2.0:markers"], "a change review's guidance depends on how a pack activated");

  process.env.PIR_MODEL = "env/model";
  assert.equal(captureRunIdentity({ mode: "change", base: "b", head: "h", model: undefined, verifierModel: undefined, plugins: [] }).model, "env/model");
  assert.equal(captureRunIdentity({ mode: "change", base: "b", head: "h", model: "flag/model", verifierModel: undefined, plugins: [] }).model, "flag/model", "the flag outranks the environment");

  const audit = captureRunIdentity({ mode: "audit", base: null, head: "c", model: undefined, verifierModel: undefined, plugins: [PACK] });
  assert.equal(audit.base, null);
  assert.deepEqual(audit.plugins, ["typescript@1.2.0"], "an audit's pack label is the pack alone");
  assert.equal(audit.projectRulesHash, null, "an audit has no change-mode rules");
  assert.equal(audit.backgroundSha256, null);
  assert.equal(audit.build.version, buildIdentity().version);
  for (const key of ["model", "verifierModel", "thinking"]) assert.ok(key in audit, `${key} is always recorded, as a value or null`);
});

test("isRunCheckpoint: a payload of this schema with the envelope a resume reads; anything else is not one", () => {
  const checkpoint = {
    schemaVersion: RUN_CHECKPOINT_SCHEMA_VERSION,
    mode: "change",
    identity: captureRunIdentity({ mode: "change", base: "b", head: "h", model: undefined, verifierModel: undefined, plugins: [] }),
    startedAt: 1,
    round: 2,
    stoppedBecause: null,
    limits: { maxRounds: 4, maxTokens: null, maxWallClockMs: null, maxFindings: null, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 },
    options: {},
    resumes: [],
    budget: new Budget({ maxRounds: 4 }).snapshot(),
    sessions: [],
    loop: { needsReview: true, coveragePasses: 0, sliceFailures: [], review: { round: 2 }, errors: { verificationErrors: 0, uncertaintyReasons: {} }, known: [], pending: [], verified: [], changeCoverage: { paged: [], delivered: [], deliveryOnly: [], reads: [] } },
  };
  assert.equal(isRunCheckpoint(JSON.parse(JSON.stringify(checkpoint))), true);
  assert.equal(isRunCheckpoint({ ...checkpoint, schemaVersion: 2 }), false, "another schema is not one this build knows how to read");
  assert.equal(isRunCheckpoint({ ...checkpoint, mode: "summary" }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint, budget: undefined }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint, loop: null }), false);
  assert.equal(isRunCheckpoint(null), false);
  assert.equal(isRunCheckpoint("checkpoint"), false);
});
