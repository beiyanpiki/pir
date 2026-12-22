import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Memory } from "../../dist/memory/index.js";
import { computeProjectIdentity } from "../../dist/memory/identity.js";
import { runDetail } from "../../dist/server/web-store.js";
import { buildIdentity } from "../../dist/findings/identity.js";
import { createTempGitRepo } from "../fixtures/helpers.js";

// ADR 0029: the web UI is GET-only, so its part in a resume is to report the
// run's standing from its checkpoint — can it be continued, why not, what the
// run carries over, and which limits would get it past what stopped it.

const LIMITS = { maxRounds: 12, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 };

function checkpoint(over = {}) {
  return {
    schemaVersion: 1,
    mode: "change",
    identity: { mode: "change", base: "b".repeat(40), head: "h".repeat(40), model: null, verifierModel: null, thinking: null, plugins: [], projectRulesHash: null, backgroundSha256: null, build: { version: "0.0.0", digest: "0".repeat(64) } },
    startedAt: 1, round: 12, stoppedBecause: "max rounds reached (12)",
    limits: LIMITS,
    options: { angles: [], slices: "auto", pluginMode: "auto", manualPlugins: [] },
    resumes: [], sessions: [],
    budget: { spentTokens: 85_000_000, spentInputTokens: 80_000_000, spentReviewerInput: 70_000_000, spentVerifierInput: 10_000_000, usage: null, missingUsage: false, priorDurationMs: 60_000 },
    loop: {
      needsReview: true, coveragePasses: 0, sliceFailures: [],
      review: { round: 12, dryRounds: 0, focus: [], investigationFeedback: [], rounds: [], stoppedBecause: "max rounds reached (12)" },
      errors: { verificationErrors: 0, uncertaintyReasons: {} },
      known: [{ identity: { fingerprint: "a".repeat(64) } }, { identity: { fingerprint: "b".repeat(64) } }],
      pending: [{ index: 0 }, { index: 1 }],
      verified: [],
      changeCoverage: { paged: [], delivered: [], deliveryOnly: [], reads: [] },
    },
    ...over,
  };
}

async function fixture() {
  const stateRoot = mkdtempSync(path.join(tmpdir(), "pir-web-resume-state-"));
  const repo = createTempGitRepo("pir-web-resume-");
  const projectId = (await computeProjectIdentity(repo.dir)).projectId;
  mkdirSync(path.join(stateRoot, projectId), { recursive: true });
  const dbPath = path.join(stateRoot, projectId, "memory.sqlite");
  const memory = await Memory.open(repo.dir, { dbPath });
  return {
    stateRoot, projectId, dbPath, memory,
    detail: (runId) => runDetail(projectId, runId, stateRoot).resume,
    cleanup() {
      try { memory.close(); } catch { /* closed by the test */ }
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

test("web-store resume: a run stopped at its round limit reports what it carries and the limit that gets it past", async () => {
  const f = await fixture();
  try {
    const run = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.findings.finishRun(run.id, { rounds: 12, candidates: 2, confirmed: 0, rejected: 0, uncertain: 0, status: "incomplete", notes: "max rounds reached (12); 2 pending" });
    f.memory.checkpoints.save(run.id, checkpoint(), true);

    const view = f.detail(run.id);
    assert.deepEqual(view, {
      resumable: true,
      mode: "change",
      reason: null,
      complete: false,
      stoppedBecause: "max rounds reached (12)",
      roundsUsed: 12,
      tokensSpent: 85_000_000,
      usageComplete: true,
      pendingCandidates: 2,
      limits: LIMITS,
      suggested: { maxRounds: 18 },
      looksLive: false,
      needsRule: false,
      needsBackground: false,
    });
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a run whose heartbeat is fresh looks live; once stale it does not", async () => {
  const f = await fixture();
  try {
    const run = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.checkpoints.save(run.id, checkpoint({ round: 1, stoppedBecause: null, limits: { ...LIMITS, maxRounds: 2 }, loop: { ...checkpoint().loop, review: { ...checkpoint().loop.review, round: 1 } } }), true);
    const live = f.detail(run.id);
    assert.equal(live.looksLive, true, "a running row with a heartbeat now");
    assert.equal(live.resumable, true, "it can be continued with --resume-force");

    f.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - 11 * 60_000, run.id);
    assert.equal(f.detail(run.id).looksLive, false, "eleven minutes without a heartbeat: its process is taken for gone");
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a completed run, a completion-stopped one and a capped one say why they cannot be continued", async () => {
  const f = await fixture();
  try {
    const complete = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.findings.finishRun(complete.id, { rounds: 2, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, status: "completed", notes: "reviewer signaled completion; 0 pending" });
    f.memory.checkpoints.save(complete.id, checkpoint({ round: 2, stoppedBecause: "reviewer signaled completion", loop: { ...checkpoint().loop, pending: [] } }), false);
    assert.equal(f.detail(complete.id).resumable, false);
    assert.equal(f.detail(complete.id).reason, "the run is complete — there is nothing to continue");

    const broken = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.findings.finishRun(broken.id, { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 1, status: "incomplete", notes: "reviewer signaled completion; 0 pending" });
    f.memory.checkpoints.save(broken.id, checkpoint({ round: 1, stoppedBecause: "reviewer signaled completion", loop: { ...checkpoint().loop, pending: [], verified: [{ status: "uncertain" }] } }), false);
    assert.equal(f.detail(broken.id).resumable, false);
    assert.match(f.detail(broken.id).reason, /^its reviewer signaled completion; what it left unfinished is not work a resume picks up$/);
    assert.equal(f.detail(broken.id).pendingCandidates, 0);

    // Capped with an empty queue and a reviewer that had signaled completion: the cap is the stop reason of an incomplete run (dogfood F-269).
    const capped = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.findings.finishRun(capped.id, { rounds: 1, candidates: 10, confirmed: 10, rejected: 0, uncertain: 0, status: "incomplete", notes: "max findings reached (10); 0 pending" });
    f.memory.checkpoints.save(capped.id, checkpoint({ round: 1, stoppedBecause: "max findings reached (10)", loop: { ...checkpoint().loop, needsReview: false, pending: [] } }), false);
    assert.equal(f.detail(capped.id).resumable, false);
    assert.equal(f.detail(capped.id).reason, "its reviewer signaled completion; what it left unfinished is not work a resume picks up", "the reason follows the run's status, as the refusal does");
  } finally {
    f.cleanup();
  }
});

test("web-store resume: an audit stopped on its token ceiling is continued by its own command; one with nothing left says so", async () => {
  const f = await fixture();
  try {
    const audit = f.memory.findings.createRun({ base: null, head: "h".repeat(40), mode: "audit" });
    f.memory.findings.finishRun(audit.id, { rounds: 1, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, status: "incomplete", notes: "token budget exhausted (85 tokens); 3 files unreviewed" });
    f.memory.checkpoints.save(audit.id, checkpoint({ mode: "audit", stoppedBecause: "token budget exhausted (85 tokens)", limits: { ...LIMITS, maxRounds: null, maxTokens: 100 }, budget: { ...checkpoint().budget, spentTokens: 85 }, loop: { review: { round: 1, dryRounds: 0, focus: [], investigationFeedback: [], rounds: [], stoppedBecause: "token budget exhausted (85 tokens)" }, errors: { verificationErrors: 0, uncertaintyReasons: {} }, unitSummaries: {} } }), true);
    // An audit's queued candidates are finding rows; the view counts them there (dogfood F-355).
    f.memory.findings.insert({
      title: "Divide by zero", claim: "Snapshot defect: division by zero in calc", trigger: "zero input",
      category: "correctness", severity: "P1", entityKey: "calc.add",
      anchors: [{ path: "src/b/calc.ts", startLine: 1 }], evidence: [{ kind: "code", path: "src/b/calc.ts", startLine: 1, excerpt: "export const add" }],
      round: 1, identity: buildIdentity({ entityKey: "calc.add", category: "correctness", claim: "Snapshot defect: division by zero in calc", trigger: "zero input" }),
      status: "candidate", memoryMatches: [],
    }, audit.id);
    const view = f.detail(audit.id);
    assert.equal(view.resumable, true, "ADR 0029 Part II: an audit is continued from its rows and its checkpoint");
    assert.equal(view.pendingCandidates, 1, "read from the run's rows: the dialog says what the audit carries over");
    assert.equal(view.mode, "audit", "the dialog builds `pir audit --resume` from this");
    assert.deepEqual(view.suggested, { maxTokens: 150 }, "the token ceiling raised; an audit has no rounds to raise");

    const drained = f.memory.findings.createRun({ base: null, head: "h".repeat(40), mode: "audit" });
    f.memory.findings.finishRun(drained.id, { rounds: 1, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, status: "incomplete", notes: "reviewer signaled completion; 1 file blocked" });
    f.memory.checkpoints.save(drained.id, checkpoint({ mode: "audit", stoppedBecause: "reviewer signaled completion", limits: { ...LIMITS, maxRounds: null }, loop: { review: { round: 1, dryRounds: 0, focus: [], investigationFeedback: [], rounds: [], stoppedBecause: "reviewer signaled completion" }, errors: { verificationErrors: 0, uncertaintyReasons: {} }, unitSummaries: {} } }), false);
    assert.equal(f.detail(drained.id).resumable, false);
    assert.equal(f.detail(drained.id).reason, "no work unit is left to run and no candidate awaits verification", "the refusal's words");
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a run that started with a rule file or a user background says the command must repeat it", async () => {
  const f = await fixture();
  try {
    const run = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.checkpoints.save(run.id, checkpoint({ identity: { ...checkpoint().identity, projectRulesHash: "ab12cd34ef56", ruleFlag: true, backgroundSha256: "9876fedcba54" } }), true);
    const view = f.detail(run.id);
    // The checkpoint keeps both only as hashes (ADR 0029 decision 2): the dialog asks for the same --rule and --background again (dogfood F-274).
    assert.equal(view.needsRule, true);
    assert.equal(view.needsBackground, true);
    assert.equal(view.resumable, true, "nothing about the standing changes: only the command grows");
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a run whose rules came from the repository's or the user's own rule file needs no --rule again (dogfood F-326)", async () => {
  const f = await fixture();
  try {
    const run = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    // The hash covers every layer that applied; only an explicit --rule is one a resume cannot resolve again by itself.
    f.memory.checkpoints.save(run.id, checkpoint({ identity: { ...checkpoint().identity, projectRulesHash: "ab12cd34ef56", ruleFlag: false } }), true);
    assert.equal(f.detail(run.id).needsRule, false, "a plain resume resolves the same layers and matches the hash");

    // A checkpoint from before the fact was recorded: asked, as before — the hash alone cannot say.
    f.memory.checkpoints.save(run.id, checkpoint({ identity: { ...checkpoint().identity, projectRulesHash: "ab12cd34ef56" } }), true);
    assert.equal(f.detail(run.id).needsRule, true);
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a checkpoint whose identity or verified list the view cannot read is the unreadable view, not a failed detail (dogfood F-359)", async () => {
  const f = await fixture();
  try {
    const run = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    // An identity that is no record is refused by the predicate; a verified list with an entry that is no record is refused by the view, which reads each. Either way the run's page gets the unreadable view, not a failed detail.
    f.memory.checkpoints.save(run.id, checkpoint({ identity: undefined }), true);
    assert.match(f.detail(run.id).reason, /^the run's checkpoint cannot be read by this pir$/);
    f.memory.checkpoints.save(run.id, checkpoint({ loop: { ...checkpoint().loop, verified: [null] } }), true);
    assert.match(f.detail(run.id).reason, /^the run's checkpoint cannot be read by this pir$/);
    assert.equal(f.detail(run.id).resumable, false);
    assert.equal(f.detail(run.id).complete, false);
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a run without a checkpoint — or an archive without the table — reports none, and the detail still loads", async () => {
  const f = await fixture();
  try {
    const run = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    assert.equal(f.detail(run.id), null, "a run that never wrote a checkpoint has no standing to report");

    f.memory.checkpoints.save(run.id, checkpoint(), true);
    f.memory.close();
    // An archive from before migration v9: run_checkpoints does not exist.
    const raw = new DatabaseSync(f.dbPath);
    raw.exec("DROP TABLE run_checkpoints");
    raw.close();
    const detail = runDetail(f.projectId, run.id, f.stateRoot);
    assert.ok(detail, "the detail still loads from an older archive");
    assert.equal(detail.resume, null);
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a completed run whose checkpoint says resumable can be continued — a ceiling refused the coverage pass for diff no session read (dogfood F-299)", async () => {
  const f = await fixture();
  try {
    const run = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.findings.finishRun(run.id, { rounds: 2, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, status: "completed", notes: "reviewer signaled completion; 0 pending" });
    f.memory.checkpoints.save(run.id, checkpoint({ round: 2, stoppedBecause: "reviewer signaled completion", limits: { ...LIMITS, maxTokens: 85_000_000 }, loop: { ...checkpoint().loop, needsReview: false, pending: [] } }), true);
    const view = f.detail(run.id);
    assert.equal(view.resumable, true, "the checkpoint's word, not the row's status");
    assert.equal(view.reason, null);
    assert.equal(view.stoppedBecause, "reviewer signaled completion");
    assert.equal(view.pendingCandidates, 0);
    assert.deepEqual(view.suggested, { maxTokens: 127_500_000 }, "the ceiling that refused the pass, and no rounds: a coverage pass bypasses the round limit");
    assert.equal(view.complete, true, "the page says of this run, and of no other, that the review is complete and a ceiling refused the pass");
  } finally {
    f.cleanup();
  }
});

test("web-store resume: a failed run that left work is resumable and is not complete — the page must not call it a refused coverage pass (dogfood F-327)", async () => {
  const f = await fixture();
  try {
    const failed = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.findings.finishRun(failed.id, { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, status: "failed", notes: "session crashed in verification" });
    f.memory.checkpoints.save(failed.id, checkpoint({ round: 1, stoppedBecause: "session crashed in verification", limits: { ...LIMITS, maxRounds: 2 } }), true);
    const view = f.detail(failed.id);
    assert.equal(view.resumable, true, "a candidate is still queued: work a resume picks up");
    assert.equal(view.complete, false, "read from the row's status — a failed run is never a complete one with unread diff, whatever a page derives from `incomplete`");

    // An in-flight run's checkpoint says resumable as well; it is not complete either.
    const running = f.memory.findings.createRun({ base: "b".repeat(40), head: "h".repeat(40) });
    f.memory.checkpoints.save(running.id, checkpoint({ round: 0, stoppedBecause: null }), true);
    assert.equal(f.detail(running.id).complete, false);
  } finally {
    f.cleanup();
  }
});
