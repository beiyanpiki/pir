import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteStore } from "../../dist/memory/sqlite-store.js";
import { FindingStore } from "../../dist/memory/finding-store.js";
import { RunCheckpointStore } from "../../dist/memory/checkpoint-store.js";

const PROJECT = "project-a";

function open() {
  const dir = mkdtempSync(path.join(tmpdir(), "pir-checkpoint-"));
  const store = SqliteStore.open(path.join(dir, "memory.sqlite"));
  return {
    dir,
    store,
    findings: new FindingStore(store, PROJECT),
    checkpoints: new RunCheckpointStore(store, PROJECT),
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A run row with an explicit start time, so tests order runs without sleeping. */
function runAt(f, startedAt, mode = "change") {
  const run = f.findings.createRun({ base: mode === "audit" ? null : "b", head: "h", mode });
  f.store.run("UPDATE review_runs SET started_at = ? WHERE id = ?", startedAt, run.id);
  return run;
}

function payload(round, extra = {}) {
  return { schemaVersion: 1, mode: "change", round, loop: { known: [], pending: [], verified: [] }, ...extra };
}

test("run_checkpoints: one row per run, rewritten in place, payload read back whole", () => {
  const f = open();
  try {
    const run = runAt(f, 1000);
    f.checkpoints.save(run.id, payload(3, { identity: { head: "h", model: null } }), true);
    const first = f.checkpoints.load(run.id);
    assert.equal(first.runId, run.id);
    assert.equal(first.schemaVersion, 1);
    assert.equal(first.round, 3);
    assert.equal(first.resumable, true);
    assert.deepEqual(first.checkpoint, payload(3, { identity: { head: "h", model: null } }));

    f.checkpoints.save(run.id, payload(5), false);
    const second = f.checkpoints.load(run.id);
    assert.equal(second.round, 5);
    assert.equal(second.resumable, false);
    assert.equal(second.checkpoint.identity, undefined, "the payload is the caller's, replaced whole");
    assert.equal(f.store.get("SELECT COUNT(*) AS n FROM run_checkpoints").n, 1, "still one row per run");
    assert.ok(second.updatedAt >= first.updatedAt);
  } finally {
    f.cleanup();
  }
});

test("run_checkpoints: latestResumableRunId selects by mode and resumability, newest first", () => {
  const f = open();
  try {
    const older = runAt(f, 1000);
    const newer = runAt(f, 2000);
    const audit = runAt(f, 3000, "audit");
    assert.equal(f.checkpoints.latestResumableRunId("change"), null, "no checkpoint, nothing to resume");

    f.checkpoints.save(older.id, payload(1), true);
    f.checkpoints.save(newer.id, payload(1), false);
    f.checkpoints.save(audit.id, payload(1, { mode: "audit" }), true);
    assert.equal(f.checkpoints.latestResumableRunId("change"), older.id, "a newer completed run is passed over");
    assert.equal(f.checkpoints.latestResumableRunId("audit"), audit.id);

    f.checkpoints.save(older.id, payload(2), false);
    assert.equal(f.checkpoints.latestResumableRunId("change"), null, "nothing left to resume in this mode");
  } finally {
    f.cleanup();
  }
});

test("run_checkpoints: latestResumableRunId passes over a run whose heartbeat is fresh when given the liveness cutoff", () => {
  const f = open();
  try {
    const older = runAt(f, 1000);
    const newer = runAt(f, 2000);
    f.checkpoints.save(older.id, payload(1), true);
    f.checkpoints.save(newer.id, payload(1), true);
    const now = Date.now();
    // The older run has ended; the newer one is still executing: a `running` row with a fresh heartbeat.
    f.store.run("UPDATE review_runs SET status = 'incomplete', finished_at = ?, updated_at = ? WHERE id = ?", now - 1000, now - 1000, older.id);
    f.store.run("UPDATE review_runs SET status = 'running', updated_at = ? WHERE id = ?", now, newer.id);
    // A run still being executed has not stopped: `latest` names the older run that did.
    assert.equal(f.checkpoints.latestResumableRunId("change", { liveSince: now - 600_000 }), older.id);
    // Once its heartbeat is ten minutes old its process is taken for gone, and it is the newest resumable run again.
    assert.equal(f.checkpoints.latestResumableRunId("change", { liveSince: now }), newer.id);
    // No cutoff: every resumable run counts, live-looking or not.
    assert.equal(f.checkpoints.latestResumableRunId("change"), newer.id);
    // A `running` row with no heartbeat on record cannot be told how old it is: not live.
    f.store.run("UPDATE review_runs SET updated_at = NULL WHERE id = ?", newer.id);
    assert.equal(f.checkpoints.latestResumableRunId("change", { liveSince: now - 600_000 }), newer.id);
    // A fresh heartbeat does not make an ended run live: the row's status decides that first.
    f.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", now, newer.id);
    f.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", now, older.id);
    assert.equal(f.checkpoints.latestResumableRunId("change", { liveSince: now - 600_000 }), older.id);
  } finally {
    f.cleanup();
  }
});

test("run_checkpoints: a run's checkpoint belongs to its project", () => {
  const f = open();
  try {
    const run = runAt(f, 1000);
    f.checkpoints.save(run.id, payload(3), true);
    const elsewhere = new RunCheckpointStore(f.store, "project-b");
    assert.equal(elsewhere.load(run.id), null, "another project cannot read it");
    elsewhere.save(run.id, payload(9), false);
    const own = f.checkpoints.load(run.id);
    assert.equal(own.round, 3, "another project's write does not replace it");
    assert.equal(own.resumable, true);
    assert.equal(elsewhere.latestResumableRunId("change"), null);
  } finally {
    f.cleanup();
  }
});

test("reopenRun: a finished run is back to running, keeping its id, start and target", () => {
  const f = open();
  try {
    const target = { commit: "c", treeId: "t", scopeVersion: 1, plannerVersion: 3, scope: { includePaths: [], skipGlobs: [] } };
    const run = f.findings.createRun({ base: null, head: "c", mode: "audit", target });
    f.findings.finishRun(run.id, { rounds: 2, candidates: 1, confirmed: 0, rejected: 0, uncertain: 1, status: "incomplete", notes: "token budget exhausted (12 tokens); 3 files unreviewed" });
    const finished = f.findings.runById(run.id);
    assert.equal(finished.status, "incomplete");
    assert.ok(finished.finishedAt !== null);
    assert.equal(finished.notes, "token budget exhausted (12 tokens); 3 files unreviewed");

    const beforeReopen = Date.now();
    f.findings.reopenRun(run.id);
    const reopened = f.findings.runById(run.id);
    assert.equal(reopened.id, run.id);
    assert.equal(reopened.status, "running");
    assert.equal(reopened.finishedAt, null);
    assert.equal(reopened.notes, null, "the earlier segment's verdict is gone with its finish");
    assert.equal(reopened.startedAt, run.startedAt, "one run, one start");
    assert.deepEqual(JSON.parse(reopened.target), target);
    assert.ok(reopened.updatedAt >= beforeReopen, "the heartbeat moves with the reopen");
    assert.equal(reopened.rounds, 2, "the counters stay until the resumed segment finishes");
  } finally {
    f.cleanup();
  }
});

test("ReviewRunRow carries the heartbeat: set at creation, advanced by touchRun", () => {
  const f = open();
  try {
    const run = f.findings.createRun({ base: "b", head: "h" });
    assert.equal(run.updatedAt, run.startedAt);
    const before = Date.now();
    f.store.run("UPDATE review_runs SET updated_at = 1 WHERE id = ?", run.id);
    f.findings.touchRun(run.id);
    const touched = f.findings.runById(run.id);
    assert.ok(touched.updatedAt >= before);
    // A row written before the heartbeat column existed reads as unknown, not as epoch.
    f.store.run("UPDATE review_runs SET updated_at = NULL WHERE id = ?", run.id);
    assert.equal(f.findings.runById(run.id).updatedAt, null);
  } finally {
    f.cleanup();
  }
});

test("reopenRun: a row whose heartbeat is still fresh is not taken, unless the caller forces it (ADR 0029)", () => {
  const f = open();
  try {
    const run = f.findings.createRun({ base: "b", head: "h" });
    const beat = (updatedAt) => f.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", updatedAt, run.id);
    const STALE = 10 * 60_000;
    const now = Date.now();

    // The heartbeat beat half a minute ago: whatever wrote it may well be alive.
    beat(now - 30_000);
    assert.equal(f.findings.reopenRun(run.id, now - STALE), false, "an ordinary resume leaves a live-looking row alone");
    assert.equal(f.findings.runById(run.id).updatedAt, now - 30_000, "and does not so much as touch it");

    // Ten minutes old: no session beats less often than that, so the process is gone.
    beat(now - STALE);
    assert.equal(f.findings.reopenRun(run.id, now - STALE), true);
    assert.equal(f.findings.runById(run.id).updatedAt >= now, true, "the reopen is the new process's first heartbeat");

    // A row from before the heartbeat existed cannot say how old it is: not live.
    beat(null);
    assert.equal(f.findings.reopenRun(run.id, now - STALE), true);

    // --resume-force: the caller knows the process is gone, fresh heartbeat or not.
    beat(now);
    assert.equal(f.findings.reopenRun(run.id, null), true);
  } finally {
    f.cleanup();
  }
});

test("reopenRun: a run written down since the caller read it is not taken from the older snapshot — the checkpoint is the proof, force or not (ADR 0029, dogfood F-425)", () => {
  const f = open();
  try {
    const run = f.findings.createRun({ base: "b", head: "h" });
    f.checkpoints.save(run.id, payload(0), true);
    const read = f.checkpoints.load(run.id);
    assert.equal(typeof read.text, "string", "the row carries its payload as stored");
    const unchanged = () => f.checkpoints.isUnchanged(run.id, read.text);
    assert.equal(f.checkpoints.isUnchanged(run.id, read.text), true, "nothing wrote the run since it was read");
    assert.equal(f.findings.reopenRun(run.id, null, unchanged), true, "so it is taken");

    // The other resume finishes its segment and writes the run down: its checkpoint first, then its row — the row's status is one the liveness test never refuses.
    f.checkpoints.save(run.id, payload(1, { resumes: [{ segment: 2 }] }), false);
    f.findings.finishRun(run.id, { rounds: 1, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, status: "completed" });
    assert.equal(f.checkpoints.isUnchanged(run.id, read.text), false, "the checkpoint is another one now");
    assert.equal(f.findings.reopenRun(run.id, null, unchanged), false, "a resume that read the run before that does not reopen it, --resume-force or not");
    assert.equal(f.findings.runById(run.id).status, "completed", "and does not so much as touch the row");

    // Read again after the other resume: the run's current state is what is taken.
    const again = f.checkpoints.load(run.id);
    assert.equal(f.findings.reopenRun(run.id, Date.now() - 60_000, () => f.checkpoints.isUnchanged(run.id, again.text)), true);
    assert.equal(f.findings.runById(run.id).status, "running");
    assert.equal(f.checkpoints.isUnchanged(run.id, again.text), true, "the reopen rewrites the row, not the checkpoint");
  } finally {
    f.cleanup();
  }
});
