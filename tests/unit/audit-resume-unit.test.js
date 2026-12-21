import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTempGitRepo } from "../fixtures/helpers.js";
import { buildRepoSnapshot } from "../../dist/changes/snapshot.js";
import { planAuditUnits } from "../../dist/core/audit-planner.js";
import { CoverageLedger } from "../../dist/core/coverage.js";
import { SqliteStore } from "../../dist/memory/sqlite-store.js";
import { FindingStore } from "../../dist/memory/finding-store.js";
import { buildIdentity } from "../../dist/findings/identity.js";

// ADR 0029 Part II: the pieces an audit resume rebuilds its state from —
// the ledger from persisted unit rows, the candidates and verdicts from
// finding rows.

function openStore() {
  const dir = mkdtempSync(path.join(tmpdir(), "pir-rebuild-"));
  const store = SqliteStore.open(path.join(dir, "memory.sqlite"));
  return { store, findings: new FindingStore(store, "project-a"), cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("FindingStore.toCandidate / toVerified: a row rebuilds the candidate and verdict it recorded", () => {
  const f = openStore();
  try {
    const run = f.findings.createRun({ base: null, head: "h".repeat(40), mode: "audit" });
    const candidate = {
      displayId: "F-101",
      title: "Divide by zero", claim: "Snapshot defect: division by zero in calc", trigger: "zero input",
      category: "correctness", severity: "P1", entityKey: "calc.add",
      anchors: [{ path: "src/b/calc.ts", startLine: 1, endLine: 1, excerpt: "export const add" }],
      evidence: [{ kind: "code", path: "src/b/calc.ts", startLine: 1, excerpt: "export const add" }],
      round: 1,
      identity: buildIdentity({ entityKey: "calc.add", category: "correctness", claim: "Snapshot defect: division by zero in calc", trigger: "zero input" }),
    };
    const candidateRow = f.findings.insert({ ...candidate, status: "candidate", memoryMatches: [] }, run.id);
    const rebuilt = f.findings.toCandidate(candidateRow);
    assert.equal(rebuilt.displayId, candidateRow.displayId, "the durable id is the candidate's id");
    assert.equal(rebuilt.title, candidate.title);
    assert.equal(rebuilt.claim, candidate.claim);
    assert.equal(rebuilt.trigger, candidate.trigger);
    assert.equal(rebuilt.category, candidate.category);
    assert.equal(rebuilt.severity, candidate.severity);
    assert.equal(rebuilt.entityKey, "calc.add");
    assert.equal(rebuilt.featureKey, undefined);
    assert.equal(rebuilt.round, 1);
    assert.deepEqual(rebuilt.identity, candidate.identity, "the identity rebuilds to the row's own fingerprint");
    assert.deepEqual(rebuilt.anchors, candidate.anchors);
    assert.deepEqual(
      rebuilt.evidence.map((item) => ({ kind: item.kind, path: item.path, startLine: item.startLine, excerpt: item.excerpt })),
      [{ kind: "code", path: "src/b/calc.ts", startLine: 1, excerpt: "export const add" }],
    );

    const verdict = {
      ...candidate,
      displayId: candidateRow.displayId,
      identity: rebuilt.identity,
      status: "confirmed",
      verifierRationale: "reachable at the pinned snapshot",
      memoryMatches: [{ memoryId: "m1", decision: "accepted_risk", scope: "entity", source: "user_explicit", claim: "known", stillApplies: true, checkedByVerifier: true }],
      confidence: 0.8,
    };
    f.findings.updateVerified(candidateRow.id, verdict);
    const verified = f.findings.toVerified(f.findings.get(candidateRow.id));
    assert.equal(verified.status, "confirmed");
    assert.equal(verified.verifierRationale, "reachable at the pinned snapshot");
    assert.equal(verified.confidence, 0.8);
    assert.equal(verified.memoryMatches.length, 1);
    assert.equal(verified.memoryMatches[0].decision, "accepted_risk");
    assert.equal(verified.rejectionGround, undefined, "no rejection ground on a confirmed row");
    assert.equal(verified.identity.fingerprint, candidateRow.fingerprint);

    // A row whose stored fingerprint does not reproduce is refused, never guessed at: dedup and issue memory key on it.
    f.store.run("UPDATE findings SET claim = ? WHERE id = ?", "A different claim entirely", candidateRow.id);
    assert.throws(() => f.findings.toCandidate(f.findings.get(candidateRow.id)), /cannot be rebuilt: its fingerprint does not reproduce from its claim, trigger, category and keys/);
    // listByRun returns exactly the run's rows, in creation order.
    const other = f.findings.createRun({ base: null, head: "h".repeat(40), mode: "audit" });
    f.findings.insert({ ...candidate, status: "candidate", memoryMatches: [] }, other.id);
    assert.equal(f.findings.listByRun(run.id).length, 1);
    assert.equal(f.findings.listByRun(other.id).length, 1);
  } finally {
    f.cleanup();
  }
});

test("FindingStore.listByRun: rows written in one millisecond come back in the order they were written (dogfood F-379)", () => {
  const f = openStore();
  try {
    const run = f.findings.createRun({ base: null, head: "h".repeat(40), mode: "audit" });
    // One millisecond for every insert, so created_at cannot order them; eleven rows cross the digit boundary where "F-10" sorts before "F-2" as text.
    const now = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      for (let index = 0; index < 11; index += 1) {
        f.findings.insert({
          displayId: `F-${index + 1}`, title: `Defect ${index}`, claim: `Snapshot defect ${index}`, trigger: `input ${index}`,
          category: "correctness", severity: "P1", entityKey: `key${index}`,
          anchors: [{ path: "src/b/calc.ts", startLine: index + 1, excerpt: "export const add" }],
          evidence: [{ kind: "code", path: "src/b/calc.ts", startLine: index + 1, excerpt: "export const add" }],
          round: 1,
          identity: buildIdentity({ entityKey: `key${index}`, category: "correctness", claim: `Snapshot defect ${index}`, trigger: `input ${index}` }),
          status: "candidate", memoryMatches: [],
        }, run.id);
      }
    } finally { Date.now = now; }
    assert.deepEqual(f.findings.listByRun(run.id).map((row) => row.displayId), Array.from({ length: 11 }, (_, index) => `F-${index + 1}`));
  } finally { f.cleanup(); }
});

test("CoverageLedger.restore: unit states carry over the resume and the file ledger follows them", async () => {
  const repo = createTempGitRepo("pir-ledger-restore-");
  try {
    repo.write("src/a/util.ts", "export const id = (x) => x;\n");
    repo.write("src/b/calc.ts", "export const add = (a, b) => a + b;\n");
    repo.commit("code");
    const snapshot = await buildRepoSnapshot(repo.dir, "HEAD", { includePaths: [], skipGlobs: [] });
    const plan = await planAuditUnits(snapshot);
    assert.equal(plan.units.length, 2);
    const [first, second] = plan.units;

    // What segment 1 did: the first unit reviewed, the second interrupted mid-session.
    const persisted = [
      { unitId: first.id, state: "reviewed", reason: null },
      { unitId: second.id, state: "in-progress", reason: "reviewer requested another pass" },
    ];
    const restored = CoverageLedger.restore(snapshot, plan.rangesByFile, plan.units, persisted);
    assert.equal(restored.unitState(first.id), "reviewed");
    assert.equal(restored.unitState(second.id), "in-progress");
    const summary = restored.summary();
    assert.equal(summary.batchesCompleted, 1);
    assert.equal(summary.filesReviewed, 1);
    assert.equal(summary.filesPartial, 0);
    assert.equal(summary.filesUnreviewed, 1, "a file owned only by the in-progress unit is still unreviewed");
    assert.equal(restored.allUnitsTerminal(), false);
    // A pending row is the default state; carrying it changes nothing.
    const fresh = new CoverageLedger(snapshot, plan.rangesByFile, plan.units);
    assert.deepEqual(CoverageLedger.restore(snapshot, plan.rangesByFile, plan.units, [{ unitId: first.id, state: "pending" }]).summary(), fresh.summary());
    // Rows the plan does not know, or a state the ledger does not have, are refused.
    assert.throws(() => CoverageLedger.restore(snapshot, plan.rangesByFile, plan.units, [{ unitId: "no-such-unit", state: "reviewed" }]), /audit ledger cannot be restored: unit no-such-unit is not one of the planned units/);
    assert.throws(() => CoverageLedger.restore(snapshot, plan.rangesByFile, plan.units, [{ unitId: first.id, state: "done" }]), /audit ledger cannot be restored: unit .* has state "done"/);
  } finally {
    repo.cleanup();
  }
});
