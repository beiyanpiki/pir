import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Memory } from "../../dist/memory/index.js";
import { bootstrapProjectMemory, refreshMemory } from "../../dist/memory/bootstrap.js";
import { applyFeedback } from "../../dist/memory/feedback.js";
import { rememberKnowledge } from "../../dist/memory/remember.js";
import { buildIdentity } from "../../dist/findings/identity.js";
import { createTempGitRepo } from "../fixtures/helpers.js";

async function openMemory(repo) {
  const dbPath = path.join(repo.dir, ".pir-test-memory.sqlite");
  return Memory.open(repo.dir, { dbPath });
}

function seedFinding(memory, overrides = {}) {
  const identity = buildIdentity({
    featureKey: overrides.featureKey ?? "payment-retry",
    entityKey: overrides.entityKey ?? "PaymentService.retry",
    category: "correctness",
    claim: overrides.claim ?? "retry quota consumed without a remote attempt",
    trigger: "gateway exception before charge",
  });
  return memory.findings.insert(
    {
      title: "retry quota bug",
      claim: identity.normalizedClaim,
      trigger: "gateway exception before charge",
      category: "correctness",
      severity: "P1",
      featureKey: overrides.featureKey ?? "payment-retry",
      entityKey: overrides.entityKey ?? "PaymentService.retry",
      anchors: [{ path: "src/pay.ts", startLine: 12 }],
      evidence: [{ kind: "code", path: "src/pay.ts", startLine: 12, excerpt: "quota++" }],
      round: 1,
      identity,
      status: "confirmed",
      memoryMatches: [],
    },
    "run-1",
  );
}

test("five-layer memory: write/read/update/invalidate/history", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    repo.write("src/pay.ts", "export const x = 1;");
    const commit = repo.commit("init");

    // project layer
    memory.projectMemory.upsert({
      architectureSummary: "API -> Service -> Repo",
      responsibilities: ["payments"],
      invariants: ["ledger entries are append-only"],
      conventions: [],
      riskAreas: [],
      featureKeys: ["payment-retry"],
      source: "agent_summary",
      createdAtCommit: commit,
      validatedAtCommit: commit,
      stale: false,
    });
    const project = memory.projectMemory.get();
    assert.equal(project.invariants[0], "ledger entries are append-only");

    // feature layer
    memory.features.upsert({
      key: "payment-retry",
      name: "Payment Retry",
      summary: "retries failed payments",
      responsibilities: [],
      invariants: ["retries consume quota per attempt"],
      entryPoints: ["POST /payment/:id/retry"],
      dependencies: [],
      relatedFeatureKeys: [],
      source: "agent_summary",
      confidence: 0.6,
      createdAtCommit: commit,
      validatedAtCommit: commit,
      stale: false,
    });
    assert.equal(memory.features.get("payment-retry").name, "Payment Retry");

    // entity layer
    memory.entities.upsert({
      symbolKey: "PaymentService.retry",
      qualifiedName: "PaymentService.retry",
      kind: "method",
      path: "src/pay.ts",
      signature: "retry(id: string): Promise<void>",
      responsibilities: ["coordinates one retry attempt"],
      invariants: [],
      notes: [],
      featureKeys: ["payment-retry"],
      source: "agent_summary",
      signatureHash: null,
      bodyHash: "abc",
      lastSeenCommit: commit,
      stale: false,
    });
    assert.equal(memory.entities.byPaths(["src/pay.ts"]).length, 1);

    // issue layer
    memory.issues.insert({
      featureKey: "payment-retry",
      entityKey: "PaymentService.retry",
      fingerprint: "fp-1",
      category: "correctness",
      claim: "quota claim",
      trigger: "t",
      decision: "expected",
      priority: null,
      rationale: "user said intentional",
      scope: "symbol",
      source: "user_explicit",
      createdAtCommit: commit,
      validUntilCommit: null,
      stale: false,
    });
    assert.equal(memory.issues.byFingerprint("fp-1").length, 1);
    assert.equal(memory.issues.suppressionEvidence(memory.issues.byFingerprint("fp-1")).length, 1);

    // findings layer
    const row = seedFinding(memory);
    assert.equal(row.displayId, "F-1");
    const second = seedFinding(memory, { claim: "another issue", entityKey: "Other.fn" });
    assert.equal(second.displayId, "F-2");
    assert.ok(memory.findings.get("F-1"));
    assert.equal(memory.findings.evidence(row.id).length, 1);

    // version history (append-only audit)
    const versions = memory.store.all(
      "SELECT * FROM memory_versions WHERE memory_type = 'feature' ORDER BY version",
    );
    assert.ok(versions.length >= 1);
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("applyFeedback: expected -> issue memory + status update + audit event", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    repo.write("src/pay.ts", "x");
    const commit = repo.commit("init");
    const finding = seedFinding(memory);

    const result = await applyFeedback(memory, {
      findingId: finding.displayId,
      decision: "expected",
      note: "retry_count counts attempts, not successes",
      commit,
    });
    assert.equal(result.newStatus, "expected");
    assert.ok(result.issueMemoryId);

    const updated = memory.findings.get(finding.displayId);
    assert.equal(updated.status, "expected");

    const events = memory.findings.listFeedbackEvents(finding.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].action, "mark_expected");

    const issues = memory.issues.byFingerprint(finding.fingerprint);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].decision, "expected");
    assert.equal(issues[0].source, "user_explicit");
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("applyFeedback: fixed -> unverified resolution, then verify marks it", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    repo.write("src/pay.ts", "x");
    const commit = repo.commit("init");
    const finding = seedFinding(memory);
    await applyFeedback(memory, { findingId: finding.displayId, decision: "fixed", commit });

    const resolutions = memory.resolutions.byFindingId(finding.id);
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0].verified, 0 || false);

    memory.resolutions.markVerified(resolutions[0].id, commit, commit);
    assert.equal(memory.resolutions.byFindingId(finding.id)[0].verified, true);
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("agent_summary decisions never act as suppression evidence", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    repo.write("a.ts", "x");
    const commit = repo.commit("init");
    memory.issues.insert({
      featureKey: null,
      entityKey: "Foo.bar",
      fingerprint: "fp-agent",
      category: "correctness",
      claim: "c",
      trigger: "t",
      decision: "wont_fix",
      priority: null,
      rationale: "agent decided",
      scope: "symbol",
      source: "agent_summary",
      createdAtCommit: commit,
      validUntilCommit: null,
      stale: false,
    });
    const matches = memory.issues.byEntity("Foo.bar");
    assert.equal(matches.length, 1);
    assert.equal(memory.issues.suppressionEvidence(matches).length, 0);
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("rememberKnowledge writes user_explicit memory at each scope", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    repo.write("a.ts", "x");
    const commit = repo.commit("init");

    rememberKnowledge(memory, {
      scope: "project",
      kind: "invariant",
      text: "All financial write paths must be idempotent",
      commit,
    });
    rememberKnowledge(memory, {
      scope: "feature",
      target: "payment-retry",
      kind: "invariant",
      text: "Each retry attempt consumes quota before remote execution",
      commit,
    });
    rememberKnowledge(memory, {
      scope: "symbol",
      target: "PaymentService.retry",
      kind: "note",
      text: "gateway calls always count as attempts",
      commit,
    });

    assert.ok(memory.projectMemory.get().invariants.includes("All financial write paths must be idempotent"));
    assert.ok(memory.features.get("payment-retry").invariants.includes("Each retry attempt consumes quota before remote execution"));
    const entity = memory.entities.get("PaymentService.retry");
    assert.equal(entity.source, "user_explicit");
    assert.ok(entity.notes.includes("gateway calls always count as attempts"));
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("matchIssueHistory: fuzzy claim fallback catches reworded duplicates across key drift", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    const { matchIssueHistory } = await import("../../dist/memory/retrieval.js");
    const { buildIdentity } = await import("../../dist/findings/identity.js");

    // First run: reviewer supplied a feature key.
    const first = buildIdentity({
      featureKey: "payment-idempotency",
      entityKey: undefined,
      category: "correctness",
      claim: "The change removes the missing-key check and the duplicate-charge rejection, so charging twice returns ok both times",
      trigger: "repeated idempotency key",
    });
    memory.issues.insert({
      featureKey: "payment-idempotency",
      entityKey: null,
      fingerprint: first.fingerprint,
      category: "correctness",
      claim: "The change removes the missing-key check and the duplicate-charge rejection, so charging twice returns ok both times",
      trigger: "repeated idempotency key",
      decision: "accepted_risk",
      priority: null,
      rationale: "gateway dedupes upstream",
      scope: "feature",
      source: "user_explicit",
      anchorPaths: ["payment.ts"],
      createdAtCommit: null,
      validUntilCommit: null,
      stale: false,
    });

    // Second run: different fingerprint, no keys at all, and a drifted
    // category (correctness -> regression), as real reviewers do.
    const second = buildIdentity({
      featureKey: undefined,
      entityKey: undefined,
      category: "regression",
      claim: "The change removes the missing-key check and the duplicate-charge check, so repeated keyless charge calls always return ok",
      trigger: "keyless charge call",
    });
    const matched = matchIssueHistory(memory, {
      fingerprint: second.fingerprint,
      normalizedClaim: second.normalizedClaim,
      category: "regression",
    });
    assert.equal(matched.length, 1);
    assert.equal(matched[0].decision, "accepted_risk");

    // Unrelated claims must not match — neither by wording...
    const other = buildIdentity({
      category: "regression",
      claim: "ledger entries are appended without balancing the books at month end",
      trigger: "cron",
    });
    assert.equal(
      matchIssueHistory(memory, { fingerprint: other.fingerprint, normalizedClaim: other.normalizedClaim, category: "regression" }).length,
      0,
    );
    // ...nor via path corroboration from a different file.
    assert.equal(
      matchIssueHistory(memory, {
        fingerprint: other.fingerprint,
        normalizedClaim: other.normalizedClaim,
        anchorPaths: ["src/ledger.ts"],
      }).length,
      0,
    );

    // Heavily reworded claim (overlap in the 0.35-0.6 band): matches ONLY
    // when the anchors point at the same file (path corroboration).
    const reworded = buildIdentity({
      category: "regression",
      claim: "guard for duplicate charges removed so the same key can be charged twice",
      trigger: "any second call",
    });
    assert.equal(
      matchIssueHistory(memory, {
        fingerprint: reworded.fingerprint,
        normalizedClaim: reworded.normalizedClaim,
        anchorPaths: ["payment.ts"],
      }).length,
      1,
    );
    assert.equal(
      matchIssueHistory(memory, {
        fingerprint: reworded.fingerprint,
        normalizedClaim: reworded.normalizedClaim,
        anchorPaths: ["src/checkout.ts"],
      }).length,
      0,
    );
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("freshness: hash mismatch marks entity stale, deletion invalidates", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    repo.write("src/pay.ts", "export const x = 1;");
    const c1 = repo.commit("init");
    memory.entities.upsert({
      symbolKey: "S",
      qualifiedName: "S",
      kind: "function",
      path: "src/pay.ts",
      signature: null,
      responsibilities: [],
      invariants: [],
      notes: [],
      featureKeys: [],
      source: "agent_summary",
      signatureHash: null,
      bodyHash: "oldhash",
      lastSeenCommit: c1,
      stale: false,
    });

    repo.write("src/pay.ts", "export const x = 2;");
    const c2 = repo.commit("change");
    const { hashFilesAtCommit, classifyFreshness } = await import("../../dist/memory/freshness.js");
    const hashes = await hashFilesAtCommit(repo.dir, c2, ["src/pay.ts"]);
    const marked = memory.entities.markStaleWhereHashMismatch(c2, hashes);
    assert.equal(marked, 1);
    assert.equal(memory.entities.get("S").stale, true);

    assert.equal(classifyFreshness({ storedHash: "a", currentHash: "a", fileExists: true }), "fresh");
    assert.equal(classifyFreshness({ storedHash: "a", currentHash: "b", fileExists: true }), "stale");
    assert.equal(classifyFreshness({ storedHash: "a", currentHash: null, fileExists: false }), "invalid");
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("matchingScope honors keys and category; keyless project decisions surface only to claim-similar candidates", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    repo.write("a.ts", "x");
    const commit = repo.commit("init");
    memory.issues.insert({
      featureKey: "payment-retry",
      entityKey: null,
      fingerprint: "fp-feature",
      category: "correctness",
      claim: "quota consumed without attempt",
      trigger: "t",
      decision: "wont_fix",
      priority: null,
      rationale: "user said ok",
      scope: "feature",
      source: "user_explicit",
      createdAtCommit: commit,
      validUntilCommit: null,
      stale: false,
    });
    memory.issues.insert({
      featureKey: null,
      entityKey: null,
      fingerprint: "fp-project",
      category: "correctness",
      claim: "unrelated project-level decision",
      trigger: "t",
      decision: "accepted_risk",
      priority: null,
      rationale: "keyless",
      scope: "project",
      source: "user_explicit",
      createdAtCommit: commit,
      validUntilCommit: null,
      stale: false,
    });

    // Scope-respecting matches: the feature-keyed decision matches its key,
    // and a project-scope decision matches project-wide (it is a declared
    // tier, ranked last). Relevance filtering for unrelated claims happens
    // one layer up, in matchIssueHistory — asserted below.
    const scoped = memory.issues.matchingScope({ featureKey: "payment-retry", category: "correctness" });
    assert.deepEqual(scoped.map((row) => row.fingerprint), ["fp-feature", "fp-project"]);

    // Different category: no match at any scope.
    assert.equal(memory.issues.matchingScope({ featureKey: "payment-retry", category: "security" }).length, 0);

    // The keyless project decision never reaches an unrelated candidate: the
    // retrieval tier requires claim overlap before a project-scope decision
    // surfaces, so only claim-similar candidates see it.
    const { matchIssueHistory } = await import("../../dist/memory/retrieval.js");
    const unrelated = matchIssueHistory(memory, {
      featureKey: "payment-refund",
      category: "correctness",
      claim: "refund path issues money before the gateway confirms the charge",
    });
    assert.equal(unrelated.length, 0);
    const related = matchIssueHistory(memory, {
      featureKey: "payment-retry",
      category: "correctness",
      claim: "unrelated project-level decision",
    });
    assert.ok(related.some((m) => m.fingerprint === "fp-project"));

    // Keyless project decisions still match through the exact fingerprint tier.
    assert.equal(memory.issues.byFingerprint("fp-project").length, 1);
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("bootstrap replaces obsolete agent-generated entries while user-added entries survive", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  const codeMap = {
    fileOverview: async () => [{ path: "src/pay.ts", nodeCount: 10 }],
  };
  // Scripted sessions: the module analyst and the project analyst each call
  // their submit tool with the scenario's draft.
  const factoryWith = (module, draft) => ({
    createSession: async (config) => ({
      prompt: async () => {
        const submit = config.tools.find((t) => t.name === "submit_module_summary" || t.name === "submit_project_memory");
        await submit.execute(submit.name === "submit_module_summary" ? module : draft);
      },
      getLastAssistantText: () => undefined,
      getLastAssistantError: () => undefined,
      dispose: () => {},
    }),
  });
  const moduleSummaryWith = (responsibility) => ({
    summary: "payment module",
    responsibilities: ["handle payments"],
    symbols: [{ name: "Pay.retry", path: "src/pay.ts", kind: "function", responsibility, invariants: [] }],
    invariants: [],
  });
  const draftWith = (invariants, featureInvariants) => ({
    architectureSummary: "arch",
    responsibilities: ["payments"],
    invariants,
    conventions: [],
    riskAreas: [],
    features: [{
      key: "payment",
      name: "Payment",
      summary: "payment flows",
      invariants: featureInvariants,
      entryPoints: [],
      symbols: ["Pay.retry"],
    }],
  });
  const bootstrap = async (module, draft) =>
    bootstrapProjectMemory({ repoRoot: repo.dir, memory, codeMap, factory: factoryWith(module, draft) });
  try {
    repo.write("src/pay.ts", "export const x = 1;");
    repo.commit("init");

    await bootstrap(moduleSummaryWith("agent-resp-old"), draftWith(["agent-old-inv"], ["agent-feat-old"]));
    let project = memory.projectMemory.get();
    assert.deepEqual(project.invariants, ["agent-old-inv"]);
    assert.deepEqual(project.agentGenerated.invariants, ["agent-old-inv"]);
    assert.deepEqual(memory.entities.get("Pay.retry").responsibilities, ["agent-resp-old"]);
    assert.deepEqual(memory.features.get("payment").invariants, ["agent-feat-old"]);

    // The user adds knowledge between bootstraps; it must survive the next one.
    memory.projectMemory.appendUserKnowledge("invariants", "user-added");

    // The agent re-bootstraps and no longer asserts the old entries.
    await bootstrap(moduleSummaryWith("agent-resp-new"), draftWith(["agent-new-inv"], ["agent-feat-new"]));
    project = memory.projectMemory.get();
    assert.deepEqual(project.invariants, ["user-added", "agent-new-inv"], "obsolete generated entries are replaced, user entries survive");
    assert.deepEqual(project.agentGenerated.invariants, ["agent-new-inv"]);
    const entity = memory.entities.get("Pay.retry");
    assert.deepEqual(entity.responsibilities, ["agent-resp-new"]);
    assert.deepEqual(entity.agentGenerated.responsibilities, ["agent-resp-new"]);
    assert.deepEqual(memory.features.get("payment").invariants, ["agent-feat-new"]);
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("verifier confidence round-trips through insert/get/updateVerified (Q4)", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    const identity = buildIdentity({
      featureKey: "conf-flow",
      entityKey: "E.conf",
      category: "correctness",
      claim: "confident claim",
      trigger: "t",
    });
    const base = {
      title: "confident finding",
      claim: "confident claim",
      trigger: "t",
      category: "correctness",
      severity: "P1",
      featureKey: "conf-flow",
      entityKey: "E.conf",
      anchors: [],
      evidence: [],
      round: 1,
      identity,
      status: "confirmed",
      memoryMatches: [],
    };
    const inserted = memory.findings.insert({ ...base, confidence: 0.82 }, "run-q4");
    assert.equal(inserted.confidence, 0.82);
    const fetched = memory.findings.get(inserted.id);
    assert.equal(fetched.confidence, 0.82);

    // The audit checkpoint path rewrites the same row including confidence.
    const updated = memory.findings.updateVerified(inserted.id, {
      status: "confirmed", verifierRationale: "re-checked", memoryMatches: [], confidence: 0.64,
    });
    assert.equal(updated.confidence, 0.64);

    // A finding without confidence (e.g. a pending candidate) persists as null.
    const bare = memory.findings.insert({ ...base, claim: "bare claim", identity: buildIdentity({
      featureKey: "conf-flow", entityKey: "E.bare", category: "correctness", claim: "bare claim", trigger: "t",
    }) }, "run-q4");
    assert.equal(bare.confidence, null);
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("verifier rejection ground round-trips through insert/get/updateVerified (rejection grounds)", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  try {
    const base = {
      title: "guarded finding", claim: "guarded claim", trigger: "t", category: "correctness",
      severity: "P2", featureKey: "ground-flow", entityKey: "E.ground", anchors: [], evidence: [], round: 1,
      identity: buildIdentity({ featureKey: "ground-flow", entityKey: "E.ground", category: "correctness", claim: "guarded claim", trigger: "t" }),
      status: "rejected", memoryMatches: [], verifierRationale: "the guard makes it unreachable",
    };
    const inserted = memory.findings.insert({ ...base, rejectionGround: "guarded" }, "run-b4");
    assert.equal(inserted.rejectionGround, "guarded");
    assert.equal(memory.findings.get(inserted.id).rejectionGround, "guarded");
    // The audit checkpoint path rewrites the same row including the ground.
    const updated = memory.findings.updateVerified(inserted.id, {
      status: "rejected", verifierRationale: "re-checked", rejectionGround: "pre-existing", memoryMatches: [], confidence: 0.5,
    });
    assert.equal(updated.rejectionGround, "pre-existing");
    // Kept rows and rows written before Rejection grounds carry no ground.
    const kept = memory.findings.insert({ ...base, claim: "kept claim", status: "confirmed", identity: buildIdentity({
      featureKey: "ground-flow", entityKey: "E.kept", category: "correctness", claim: "kept claim", trigger: "t",
    }) }, "run-b4");
    assert.equal(kept.rejectionGround, null);
  } finally {
    memory.close();
    repo.cleanup();
  }
});

test("migration v8: an existing (pre-ground) db upgrades in place (rejection grounds)", async () => {
  const repo = createTempGitRepo("pir-ground-mig-");
  const dbPath = `${repo.dir}/.pir/memory.sqlite`;
  const memory = await Memory.open(repo.dir, { dbPath });
  const run = memory.findings.createRun({ base: "b", head: "h" });
  const row = memory.findings.insert({
    title: "pre-ground finding", claim: "pre-ground claim", trigger: "t", category: "correctness",
    severity: "P2", featureKey: "mig8", entityKey: "E.mig8", anchors: [], evidence: [],
    round: 1, identity: buildIdentity({ featureKey: "mig8", entityKey: "E.mig8", category: "correctness", claim: "pre-ground claim", trigger: "t" }),
    status: "rejected", memoryMatches: [], verifierRationale: "legacy rejection",
  }, run.id);
  memory.close();

  // Simulate a v7 db: drop the column and its migration record.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("BEGIN");
  db.exec("ALTER TABLE findings DROP COLUMN rejection_ground");
  db.exec("DELETE FROM _migrations WHERE version >= 8");
  db.exec("COMMIT");
  db.close();

  const upgraded = await Memory.open(repo.dir, { dbPath });
  try {
    const columns = upgraded.store.all("PRAGMA table_info(findings)").map((r) => r.name);
    assert.ok(columns.includes("rejection_ground"), `rejection_ground column missing: ${columns.join(",")}`);
    const survived = upgraded.findings.get(row.displayId);
    assert.ok(survived, "row survives the upgrade");
    assert.equal(survived.rejectionGround, null);
  } finally {
    upgraded.close();
    repo.cleanup();
  }
});

test("migration v7: an existing (pre-confidence) db upgrades in place (Q4)", async () => {
  const repo = createTempGitRepo("pir-conf-mig-");
  const dbPath = `${repo.dir}/.pir/memory.sqlite`;
  const memory = await Memory.open(repo.dir, { dbPath });
  const run = memory.findings.createRun({ base: "b", head: "h" });
  const identity = buildIdentity({
    featureKey: "mig", entityKey: "E.mig", category: "correctness", claim: "migration claim", trigger: "t",
  });
  const row = memory.findings.insert({
    title: "migrated finding", claim: "migration claim", trigger: "t", category: "correctness",
    severity: "P2", featureKey: "mig", entityKey: "E.mig", anchors: [], evidence: [],
    round: 1, identity, status: "confirmed", memoryMatches: [],
  }, run.id);
  memory.close();

  // Simulate a v6 db: drop both later columns and their migration records.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("BEGIN");
  db.exec("ALTER TABLE findings DROP COLUMN confidence");
  db.exec("ALTER TABLE findings DROP COLUMN rejection_ground");
  db.exec("DELETE FROM _migrations WHERE version >= 7");
  db.exec("COMMIT");
  db.close();

  // Reopening re-applies v7: the column is back, the row survives (its
  // confidence is gone with the column — nullable means "not on record").
  const upgraded = await Memory.open(repo.dir, { dbPath });
  try {
    const columns = upgraded.store.all("PRAGMA table_info(findings)").map((r) => r.name);
    assert.ok(columns.includes("confidence"), `confidence column missing: ${columns.join(",")}`);
    const survived = upgraded.findings.get(row.displayId);
    assert.ok(survived, "row survives the upgrade");
    assert.equal(survived.confidence, null);
    // Re-running is a no-op (already claimed at the current version).
    const again = await Memory.open(repo.dir, { dbPath });
    try {
      const reread = again.findings.get(row.displayId);
      assert.ok(reread);
      assert.equal(reread.confidence, null);
    } finally {
      again.close();
    }
  } finally {
    upgraded.close();
    repo.cleanup();
  }
});

test("bootstrap and refresh report summed measured sub-session usage", async () => {
  const repo = createTempGitRepo();
  const memory = await openMemory(repo);
  const codeMap = { fileOverview: async () => [{ path: "src/pay.ts", nodeCount: 10 }] };
  const usage = { inputTokens: 50, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 5, totalTokens: 70, cost: 0.004, durationMs: 3, toolCalls: 1, repeatedToolCalls: 0 };
  const moduleSummary = {
    summary: "payment module",
    responsibilities: ["handle payments"],
    symbols: [{ name: "Pay.retry", path: "src/pay.ts", kind: "function", responsibility: "retry payments", invariants: [] }],
    invariants: [],
  };
  const draft = {
    architectureSummary: "arch", responsibilities: ["payments"], invariants: [], conventions: [], riskAreas: [],
    features: [{ key: "payment", name: "Payment", summary: "payment flows", invariants: [], entryPoints: [], symbols: ["Pay.retry"] }],
  };
  // Scripted sessions that submit the scenario payload and, when measured,
  // report one usage snapshot each — the only difference between the lanes.
  const factoryWith = (measured) => ({
    createSession: async (config) => ({
      prompt: async () => {
        const submit = config.tools.find((t) => t.name === "submit_module_summary" || t.name === "submit_project_memory");
        await submit.execute(submit.name === "submit_module_summary" ? moduleSummary : draft);
      },
      getLastAssistantText: () => undefined,
      getLastAssistantError: () => undefined,
      ...(measured ? { getUsage: () => ({ ...usage }) } : {}),
      dispose: () => {},
    }),
  });
  try {
    repo.write("src/pay.ts", "export const x = 1;");
    repo.commit("init");

    const boot = await bootstrapProjectMemory({ repoRoot: repo.dir, memory, codeMap, factory: factoryWith(true) });
    assert.deepEqual(
      boot.usage,
      { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 10, totalTokens: 140, cost: 0.008, durationMs: 6, toolCalls: 2, repeatedToolCalls: 0 },
      "module + aggregation sessions are summed",
    );

    const quiet = await bootstrapProjectMemory({ repoRoot: repo.dir, memory, codeMap, factory: factoryWith(false) });
    assert.equal(quiet.usage, undefined, "sessions without measurements leave usage unset");

    repo.write("src/pay.ts", "export const x = 2;");
    repo.commit("change");
    const refresh = await refreshMemory({ repoRoot: repo.dir, memory, factory: factoryWith(true) });
    assert.deepEqual(refresh.usage, usage, "the single refresh session's usage is reported as-is");
  } finally {
    memory.close();
    repo.cleanup();
  }
});
