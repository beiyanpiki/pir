import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLiveRunProjection,
  reduceLiveRunProjection,
  mergeSessionIdentities,
  sessionIdentity,
} from "../../web/src/lib/live-projection.ts";

const base = { runId: "r1", projectId: "p", seq: 1, ts: 10 };

test("live projection keeps SSE connection state independent from execution", () => {
  let state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, kind: "run-start", mode: "change", base: "b", head: "h", model: null } });
  state = reduceLiveRunProjection(state, { type: "connection", state: "open" });
  state = reduceLiveRunProjection(state, { type: "connection", state: "error" });
  assert.equal(state.executionState, "running");
  assert.equal(state.connectionState, "error");
});

test("run-end is authoritative for counts and terminal state", () => {
  let state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 2, kind: "run-start", mode: "audit", base: null, head: "h", model: "m" } });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 3, kind: "run-end", status: "incomplete", stoppedBecause: "budget", durationMs: 20, counts: { rounds: 2, candidates: 3, confirmed: 1, rejected: 1, uncertain: 1, pending: 0 }, findings: [] } });
  assert.equal(state.executionState, "incomplete");
  assert.equal(state.counts.confirmed, 1);
  assert.equal(state.end.stoppedBecause, "budget");
});

test("session identity merges live transcript basename with archived file", () => {
  const live = { sessionId: "reviewer-1-r1", sessionKind: "reviewer", role: "reviewer", model: null, prompt: "p", startedAt: 1, endedAt: 2, items: [], transcriptFile: "/state/p/transcripts/r1/reviewer-r1.json" };
  const persisted = { file: "reviewer-r1.json", sessionKind: "reviewer" };
  assert.equal(sessionIdentity(live), "persisted:reviewer-r1.json");
  assert.equal(mergeSessionIdentities([live], [persisted]).length, 1);
});

test("REST calibration enriches live sessions and cannot revive a terminal run", () => {
  let state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, kind: "session-start", sessionId: "s", sessionKind: "verifier", role: "v", model: null, prompt: "p" } });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 2, kind: "run-end", status: "failed", stoppedBecause: "error", durationMs: 20, counts: { rounds: 2, candidates: 3, confirmed: 1, rejected: 1, uncertain: 1, pending: 0 }, findings: [] } });
  state = reduceLiveRunProjection(state, { type: "detail", detail: { run: { runId: "r1", status: "running", finishedAt: null, rounds: 1 }, manifest: null, live: { end: null, lastEventAt: 5, sessions: [{ sessionId: "s", sessionKind: "verifier", transcriptFile: "s.json", round: 1, endedAt: 6 }] } } });
  assert.equal(state.executionState, "failed");
  assert.equal(state.sessions[0].transcriptFile, "s.json");
  assert.equal(state.sessions[0].endedAt, 6);
  assert.equal(state.lastSeq, 2);
});

test("runtime identity reconciliation gives stream and rail the same durable anchor", async () => {
  const { sessionAnchor, workflowSessions } = await import("../../web/src/lib/live-projection.ts");
  const start = { ...base, kind: "session-start", sessionId: "s", sessionKind: "verifier", role: "v", model: null, prompt: "p", displayId: "F-1" };
  const ref = { file: "v.json", sessionId: "s", sessionKind: "verifier", displayId: "F-1", findingIdMap: [{ from: "F-1", to: "F-201" }] };
  const identities = mergeSessionIdentities([start], [ref, ref]);
  assert.equal(identities.length, 1);
  assert.equal(identities[0].key, "persisted:v.json");
  const workflow = workflowSessions([start, { ...base, seq: 2, kind: "session-end", sessionId: "s", error: "oops" }], [ref]);
  assert.equal(workflow.length, 1);
  assert.equal(workflow[0].status, "failed");
  assert.equal(workflow[0].label, "F-201");
  assert.deepEqual(workflow[0].findingIds, ["F-201"]);
  assert.ok(workflow[0].aliases.includes("runtime:s"));
  assert.notEqual(sessionAnchor("persisted:a.b.json"), sessionAnchor("persisted:a-b.json"));
});

test("angle collector IDs resolve through runtime IDs to durable findings", async () => {
  const { workflowSessions } = await import("../../web/src/lib/live-projection.ts");
  const result = workflowSessions(null, [{ file: "reviewer.json", sessionKind: "reviewer", angle: "correctness", idMap: [{ from: "F-1", to: "F-3" }], findingIdMap: [{ from: "F-3", to: "F-99" }] }]);
  assert.deepEqual(result[0].findingMappings, [{ from: "F-1", to: "F-99" }]);
  assert.deepEqual(workflowSessions([{ ...base, kind: "session-start", sessionId: "s", sessionKind: "verifier", role: "v", model: null, prompt: "p", displayId: "F-1" }], [])[0].findingIds, []);
});

test("terminal REST calibration survives older SSE replay and running snapshots", () => {
  let state = createLiveRunProjection("r1");
  const run = { runId: "r1", status: "completed", finishedAt: 100, rounds: 2, candidates: 3, confirmed: 2, rejected: 1, uncertain: 0 };
  state = reduceLiveRunProjection(state, { type: "detail", detail: { run, manifest: null } });
  // The registry's replay of the ended segment, arriving after the snapshot: its start is history, not a resume.
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, kind: "run-start", mode: "change", base: "b", head: "h", model: null }, replay: true });
  state = reduceLiveRunProjection(state, { type: "detail", detail: { run: { ...run, status: "running", finishedAt: null }, manifest: null } });
  assert.equal(state.executionState, "completed");
  assert.equal(state.counts.confirmed, 2);
});

test("a slice session is labelled slice i/K — from its live start or its persisted ref — with the retry marker (ADR 0027)", async () => {
  const { workflowSessions, sliceLabel } = await import("../../web/src/lib/live-projection.ts");
  const start = (sessionId, extra) => ({ ...base, sessionId, kind: "session-start", sessionKind: "reviewer", role: "code reviewer", model: null, round: 1, prompt: "p", ...extra });
  const live = [start("s1", { slice: 1, sliceTotal: 3 }), start("s2", { slice: 2, sliceTotal: 3, sliceRetry: true })];
  const refs = [{ file: "reviewer-r1-slice-3.json", sessionKind: "reviewer", round: 1, slice: 3, sliceTotal: 3 }];
  assert.deepEqual(workflowSessions(live, refs).map((session) => session.label), ["slice 1/3", "slice 2/3 (retry)", "slice 3/3"], "live sessions in event order, then the archived one");
  // The other labels are as they were, and a session that is not a slice's has no slice label.
  assert.equal(workflowSessions([start("s4", { angle: "security" })], [])[0].label, "security");
  assert.equal(workflowSessions([start("s5")], [])[0].label, "reviewer");
  assert.equal(sliceLabel({}), undefined);
  assert.equal(sliceLabel(undefined), undefined);
  assert.equal(sliceLabel({ slice: 4 }), "slice 4/?", "a count that never arrived does not hide the position");
});

test("a coverage pass session is labelled coverage pass — from its live start or its persisted ref (ADR 0025)", async () => {
  const { workflowSessions, coveragePassLabel } = await import("../../web/src/lib/live-projection.ts");
  const start = (sessionId, extra) => ({ ...base, sessionId, kind: "session-start", sessionKind: "reviewer", role: "code reviewer", model: null, round: 2, prompt: "p", ...extra });
  const live = [start("s1", { coveragePass: true }), start("s2")];
  const refs = [{ file: "reviewer-r1.json", sessionKind: "reviewer", round: 1 }, { file: "reviewer-r3-coverage.json", sessionKind: "reviewer", round: 3, coveragePass: true }];
  assert.deepEqual(workflowSessions(live, refs).map((session) => session.label), ["coverage pass", "reviewer", "reviewer", "coverage pass"], "live sessions in event order, then the archived ones");
  // A display id still outranks the pass label, and a pass that is not marked has none.
  assert.equal(workflowSessions([start("s3", { coveragePass: true, displayId: "F-1" })], [])[0].label, "F-1");
  assert.equal(coveragePassLabel({ coveragePass: false }), undefined);
  assert.equal(coveragePassLabel(undefined), undefined);
});

test("rounds name their kind, and failed slices surface in round order and one line each (ADR 0027)", async () => {
  const { roundKind, failedSliceRounds, sliceFailureLines } = await import("../../web/src/lib/live-projection.ts");
  assert.equal(roundKind({ coveragePass: true }), "coverage pass");
  assert.equal(roundKind({ slices: { total: 13, failed: [] } }), "13 slices");
  assert.equal(roundKind({ slices: { total: 13, failed: [3, 7] } }), "13 slices · 2 not reviewed");
  assert.equal(roundKind({}), undefined);

  // Fixture shapes from tests/integration/slices-cli.test.js and slice-fanout.test.js.
  assert.deepEqual(failedSliceRounds([
    { round: 1, candidates: 4, fresh: 2, confirmed: 1, rejected: 0, uncertain: 0, slices: { total: 13, failed: [3, 7] }, summary: "fan-out" },
    { round: 2, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 0, coveragePass: true, summary: "pass" },
    { round: 3, candidates: 0, fresh: 0, confirmed: 0, rejected: 0, uncertain: 0, slices: { total: 4, failed: [] }, summary: "clean" },
  ]), [{ round: 1, total: 13, failed: [3, 7] }]);

  const lines = sliceFailureLines([
    { slice: 2, files: ["src/f02.ts", "src/f03.ts"], error: "reviewer did not call finish_round; round incomplete", unreadHunks: 0 },
    { slice: 5, files: ["src/f08.ts"], error: "not started: token budget exhausted (max tokens)", unreadHunks: 3 },
  ]);
  assert.equal(lines[0], "slice 2 not reviewed (src/f02.ts, src/f03.ts): reviewer did not call finish_round; round incomplete — its diff reached coverage passes or other sessions' reads only; no session reviewed it as its own");
  assert.equal(lines[1], "slice 5 not reviewed (src/f08.ts): not started: token budget exhausted (max tokens) — 3 hunk(s) of its diff reached no session");
  assert.deepEqual(sliceFailureLines([]), []);
});

test("stageProgress skips info lines so retries and announcements keep the stage label", async () => {
  const { stageProgress } = await import("../../web/src/lib/live-projection.ts");
  const progress = (phase, message, seq) => ({ ...base, seq, kind: "progress", phase, message });
  const events = [
    progress("round-start", "review round 1", 1),
    progress("info", "slice fan-out: 12 reviewed file(s) → 13 slice(s)", 2),
    progress("info", "model request in reviewer session failed; retry 1 of 5 in 10s: rate limit", 3),
    progress("verify", "verifying F-101", 4),
    progress("info", "coverage pass 1: delivering 2 unread diff hunk(s) across 1 file(s)", 5),
  ];
  assert.equal(stageProgress(events)?.phase, "verify", "the newest non-info stage wins");
  assert.equal(stageProgress([progress("info", "retry 2 of 5 in 20s: rate limit", 1)])?.phase, undefined, "only narration means no stage");
  assert.equal(stageProgress(null), undefined);
  assert.equal(stageProgress([]), undefined);
});

// --- ADR 0029: a resumed segment reopens the projection ---

test("a resumed run-start reopens a projection that folded the earlier segment's end", () => {
  const runStartEvent = (seqNo) => ({ ...base, seq: seqNo, kind: "run-start", mode: "change", base: "b", head: "h", model: null });
  const roundEnd = (seqNo) => ({ ...base, seq: seqNo, kind: "progress", phase: "round-end", round: 1, message: "round 1", roundInfo: { round: 1, candidates: 1, fresh: 1, confirmed: 0, rejected: 1, uncertain: 0, pending: 0, summary: "s", reviewerRan: true } });
  const counts = { rounds: 1, candidates: 1, confirmed: 0, rejected: 1, uncertain: 0, pending: 0 };
  let state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "event", event: runStartEvent(1) });
  state = reduceLiveRunProjection(state, { type: "event", event: roundEnd(2) });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 3, kind: "run-end", status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9, counts, findings: [] } });
  assert.equal(state.executionState, "incomplete");
  assert.equal(state.end.status, "incomplete");
  assert.equal(state.rounds.length, 1);

  // The resumed segment's run-start carries a seq past the ended segment (the registry keeps one sequence per run).
  state = reduceLiveRunProjection(state, { type: "event", event: runStartEvent(4) });
  assert.equal(state.executionState, "running", "the run is running again");
  assert.equal(state.end, null, "the ended record is not its state any more");
  assert.equal(state.counts, null);
  assert.equal(state.rounds.length, 1, "the run's rounds so far stay; a resumed run's rounds continue");
  assert.equal(state.lastSeq, 4);

  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 5, kind: "progress", phase: "round-start", round: 2, message: "review round 2" } });
  assert.equal(state.executionState, "running", "events of the resumed segment fold instead of being pinned to the ended state");
  assert.equal(state.phase, "round-start");
  assert.equal(state.round, 2);
});

// --- ADR 0029: a page opened on a stopped run follows the segment that continues it ---

const stoppedDetail = (resumable) => ({
  run: { runId: "r1", status: "incomplete", finishedAt: 100, incomplete: true, stoppedBecause: "max rounds reached (1)", durationMs: 9, rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0 },
  manifest: { rounds: [{ round: 1, candidates: 1, fresh: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1, summary: "s", reviewerRan: true }] },
  live: null,
  ...(resumable === null ? {} : { resume: { resumable } }),
});

test("a page opened on a stopped, resumable run knows only its record until the segment that continues it starts", () => {
  let state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "detail", detail: stoppedDetail(true) });
  assert.equal(state.executionState, "incomplete");
  assert.equal(state.resumable, true, "the detail says a resume can pick the run up");
  assert.equal(state.end, null, "no end was ever folded: the run ended before this page watched");
  assert.equal(state.rounds.length, 1, "the rounds the manifest recorded are the run's so far");

  // The resumed segment's run-start, live on the waiting stream — at ts 500, after the finish the stopped row carries.
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, ts: 500, kind: "run-start", mode: "change", base: "b", head: "h", model: null } });
  assert.equal(state.executionState, "running", "the run is running again");
  assert.equal(state.phase, null);
  assert.equal(state.counts, null);
  assert.equal(state.rounds.length, 1, "its rounds continue, they do not restart");

  // A REST snapshot fetched a moment before the row was reopened says incomplete — its finish, at 100, is the stopped segment's, from before the start the stream saw; the registry holds the run without an end.
  state = reduceLiveRunProjection(state, { type: "detail", detail: { ...stoppedDetail(true), live: { end: null, lastEventAt: 501, sessions: [] } } });
  assert.equal(state.executionState, "running", "a stale row does not end a run the stream saw restart");

  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 2, ts: 600, kind: "progress", phase: "round-end", round: 2, message: "round 2", roundInfo: { round: 2, candidates: 0, fresh: 0, confirmed: 1, rejected: 0, uncertain: 0, pending: 0, summary: "v", reviewerRan: false } } });
  assert.equal(state.executionState, "running");
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 3, ts: 700, kind: "run-end", status: "completed", stoppedBecause: "reviewer signaled completion", durationMs: 77, counts: { rounds: 2, candidates: 1, confirmed: 1, rejected: 0, uncertain: 0, pending: 0 }, findings: [] } });
  assert.equal(state.executionState, "completed");
  assert.equal(state.end.durationMs, 77);
  assert.equal(state.counts.rounds, 2);
});

test("a connection's replay of the segment that ended never reopens a projection; a live start does, whatever the detail last said of continuing it", () => {
  // The detail fetched before a resume reopened the row says nothing can be continued; a live start under the run's id is the run running again all the same (dogfood F-324).
  let state = reduceLiveRunProjection(createLiveRunProjection("r1"), { type: "detail", detail: stoppedDetail(false) });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, kind: "run-start", mode: "change", base: "b", head: "h", model: null } });
  assert.equal(state.executionState, "running", "the stream saw the run start; the detail was a moment older");

  // Ended inside the registry's grace, page opened on it: the replay carries the
  // segment that ended, run-start first. That start is history.
  state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "detail", detail: { ...stoppedDetail(true), live: { end: { status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9, ts: 9, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] }, lastEventAt: 9, sessions: [] } } });
  assert.equal(state.executionState, "incomplete");
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, kind: "run-start", mode: "change", base: "b", head: "h", model: null }, replay: true });
  assert.equal(state.executionState, "incomplete", "a replayed run-start is the segment that already ended");
  assert.equal(state.end.status, "incomplete");
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 2, kind: "session-start", sessionId: "s", sessionKind: "reviewer", role: "code reviewer", model: null, prompt: "p", round: 1 }, replay: true });
  assert.equal(state.executionState, "incomplete", "and the rest of the replay stays history");
  // The segment that continues it is not history.
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 3, kind: "run-start", mode: "change", base: "b", head: "h", model: null } });
  assert.equal(state.executionState, "running");
  assert.equal(state.end, null);
});

test("a detail fetched before the resume, carrying the ended segment's end, does not end a run the stream saw start again (dogfood F-362)", () => {
  let state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "detail", detail: stoppedDetail(true) });
  // The resumed segment's start, live on the waiting stream, at ts 500.
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, ts: 500, kind: "run-start", mode: "change", base: "b", head: "h", model: null } });
  assert.equal(state.executionState, "running");
  // A REST snapshot taken at ts 400 — the registry still held the segment that ended — lands now.
  const stale = { ...stoppedDetail(true), live: { end: { status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9, ts: 400, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] }, lastEventAt: 400, sessions: [] } };
  state = reduceLiveRunProjection(state, { type: "detail", detail: stale });
  assert.equal(state.executionState, "running", "an end older than the start the stream saw is the segment that ended, not this run's state");
  assert.equal(state.end, null);
  // The segment's own end, newer than its start, is the run's.
  const fresh = { ...stoppedDetail(false), run: { ...stoppedDetail(false).run, status: "completed", finishedAt: 900 }, live: { end: { status: "completed", stoppedBecause: "reviewer signaled completion", durationMs: 400, ts: 900, counts: { rounds: 2, candidates: 1, confirmed: 1, rejected: 0, uncertain: 0, pending: 0 }, findings: [] }, lastEventAt: 900, sessions: [] } };
  state = reduceLiveRunProjection(state, { type: "detail", detail: fresh });
  assert.equal(state.executionState, "completed");
});

test("a detail fetched before the resume with no registry copy at all — this server holds nothing of the run — does not end a run the stream saw start again either (dogfood F-433)", () => {
  let state = createLiveRunProjection("r1");
  state = reduceLiveRunProjection(state, { type: "detail", detail: stoppedDetail(true) });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, ts: 500, kind: "run-start", mode: "change", base: "b", head: "h", model: null } });
  assert.equal(state.executionState, "running");
  // A REST snapshot taken at ts 100 — the row as it stopped — lands now with no `live` at all: the registry of the page's server does not hold a run that was resumed elsewhere.
  const { live: _live, ...noRegistry } = stoppedDetail(true);
  state = reduceLiveRunProjection(state, { type: "detail", detail: noRegistry });
  assert.equal(state.executionState, "running", "a finish older than the start the stream saw is the segment that ended, not this run's state");
  assert.equal(state.end, null);
  // The segment goes on and the page follows it: a progress event is not pinned behind an ended state.
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 2, ts: 600, kind: "progress", phase: "verify", round: 2, message: "Verifying" } });
  assert.equal(state.phase, "verify");
  assert.equal(state.executionState, "running");
  // A row that finished after that start is the run's, registry copy or not: the run was written down again.
  const { live: _again, ...finished } = stoppedDetail(false);
  state = reduceLiveRunProjection(state, { type: "detail", detail: { ...finished, run: { ...finished.run, status: "completed", incomplete: false, finishedAt: 900 } } });
  assert.equal(state.executionState, "completed");
});

test("a run whose segment the stream saw start died with the registry still holding it, and was continued elsewhere and finished there — the row's later finish is the run's state (dogfood F-489)", () => {
  let state = createLiveRunProjection("r1");
  // The page replays the segment whose process died: nothing ended it, so its run-start is the replay's last frame and reads as live — at ts 500. The registry keeps the segment without an end.
  const dead = () => ({ ...stoppedDetail(true), run: { ...stoppedDetail(true).run, status: "running", incomplete: false, stoppedBecause: null, finishedAt: null, durationMs: null }, resume: { resumable: true, looksLive: false }, live: { end: null, lastEventAt: 600, sessions: [] } });
  state = reduceLiveRunProjection(state, { type: "detail", detail: dead() });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, ts: 500, kind: "run-start", mode: "change", base: "b", head: "h", model: null } });
  assert.equal(state.executionState, "running");
  // Continued from a terminal and finished there, at 900: the registry's copy says nothing of the run since the segment died.
  const { live: _live, ...row } = stoppedDetail(false);
  const finished = () => ({ ...row, run: { ...row.run, status: "completed", incomplete: false, stoppedBecause: "reviewer signaled completion", finishedAt: 900, durationMs: 400, rounds: 2, confirmed: 1 }, live: { end: null, lastEventAt: 600, sessions: [] } });
  state = reduceLiveRunProjection(state, { type: "detail", detail: finished() });
  assert.equal(state.executionState, "completed", "a row finished after the start the stream saw is not a snapshot from before it");
  assert.equal(state.end, null, "no end reached this page: the counts are the row's");
  assert.deepEqual(state.counts, { rounds: 2, candidates: 1, confirmed: 1, rejected: 0, uncertain: 0, pending: 0 });
  // The record read again half a minute later, as a watching page does, says the same.
  state = reduceLiveRunProjection(state, { type: "detail", detail: finished() });
  assert.equal(state.executionState, "completed", "not running again behind the registry's copy");
});

test("a run continued elsewhere and finished there replaces the end of the segment a page folded from its replay — the row's finish is the newer fact (dogfood F-432)", () => {
  let state = createLiveRunProjection("r1");
  // A page opened on the stopped run inside the registry's grace folds the ended segment's replay: its end, at ts 200.
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, ts: 100, kind: "run-start", mode: "change", base: "b", head: "h", model: null }, replay: true });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 2, ts: 200, kind: "run-end", status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] }, replay: true });
  assert.equal(state.executionState, "incomplete");
  assert.ok(state.end);
  // The record read again says what it said: the row of the segment that ended — finished before that end was emitted — leaves the folded end in place.
  state = reduceLiveRunProjection(state, { type: "detail", detail: { ...stoppedDetail(true), live: null } });
  assert.equal(state.executionState, "incomplete");
  assert.ok(state.end, "the same segment's row does not unseat its folded end");
  // Continued elsewhere and finished there: the row says so with a later finish, and nothing reached the stream.
  state = reduceLiveRunProjection(state, { type: "detail", detail: { ...stoppedDetail(false), run: { ...stoppedDetail(false).run, status: "completed", incomplete: false, finishedAt: 300, rounds: 2, confirmed: 1 }, live: null } });
  assert.equal(state.executionState, "completed");
  assert.equal(state.end, null, "the folded end was the segment's that ended before");
  assert.equal(state.phase, null, "and so was its phase");
  assert.deepEqual(state.counts, { rounds: 2, candidates: 1, confirmed: 1, rejected: 0, uncertain: 0, pending: 0 }, "and the counts are the row's");
});

test("a run finished again elsewhere stays finished: the registry's copy of the segment that ended is not handed back by the next record (dogfood F-475)", () => {
  let state = createLiveRunProjection("r1");
  // The page folded the ended segment's replay: its end, at ts 200.
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 1, ts: 100, kind: "run-start", mode: "change", base: "b", head: "h", model: null }, replay: true });
  state = reduceLiveRunProjection(state, { type: "event", event: { ...base, seq: 2, ts: 200, kind: "run-end", status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [] }, replay: true });
  // The registry still holds that segment — its grace has not passed — while the row says the run was continued elsewhere and finished at 300.
  const registryEnd = { status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 9, counts: { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 }, findings: [], ts: 200 };
  const finished = () => ({ ...stoppedDetail(false), run: { ...stoppedDetail(false).run, status: "completed", incomplete: false, finishedAt: 300, rounds: 2, confirmed: 1 }, live: { end: registryEnd, lastEventAt: 200, sessions: [] } });
  state = reduceLiveRunProjection(state, { type: "detail", detail: finished() });
  assert.equal(state.executionState, "completed");
  assert.equal(state.end, null);
  // The record is read again half a minute later, as a waiting page does: the registry's copy is the same end, and it is not the run's state now.
  state = reduceLiveRunProjection(state, { type: "detail", detail: finished() });
  assert.equal(state.executionState, "completed", "not the ended segment's incomplete again");
  assert.equal(state.end, null);
});

test("control frames change nothing in the projection", () => {
  const state = createLiveRunProjection("r1");
  assert.equal(reduceLiveRunProjection(state, { type: "event", event: { kind: "waiting", runId: "r1" } }), state);
  assert.equal(reduceLiveRunProjection(state, { type: "event", event: { kind: "ready", runId: "r1" } }), state);
  const watching = reduceLiveRunProjection(state, { type: "connection", state: "watching" });
  assert.equal(watching.connectionState, "watching");
  assert.equal(watching.executionState, "unknown");
});
