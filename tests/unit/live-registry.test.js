import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveRegistry } from "../../dist/server/live-registry.js";
import { createRunEventSink, emitRunEventForTest } from "../../dist/observability/run-events.js";

// Budget and grace behavior of the live buffer (F-18 regression): the caps
// are constructor-configurable so these tests run in kilobytes and
// milliseconds instead of 32 MB and 5 minutes. Timestamps must be real —
// the grace sweep compares against Date.now().

let seqCounter = 0;
const seq = () => {
  seqCounter += 1;
  return seqCounter;
};

const runStart = (runId, ts = Date.now()) => ({
  kind: "run-start", runId, projectId: "p", seq: seq(), ts,
  mode: "change", base: null, head: "h", model: null,
});
const sessionStart = (runId, sessionId, prompt, ts = Date.now()) => ({
  kind: "session-start", runId, projectId: "p", seq: seq(), ts,
  sessionId, sessionKind: "reviewer", role: "code reviewer", model: null, prompt,
});
const delta = (runId, sessionId, text, ts = Date.now(), deltaType = "text") => ({
  kind: "session-delta", runId, projectId: "p", seq: seq(), ts,
  sessionId, deltaType, text,
});
const sessionEnd = (runId, sessionId, ts = Date.now()) => ({
  kind: "session-end", runId, projectId: "p", seq: seq(), ts, sessionId,
});
const block = (runId, sessionId, text, ts = Date.now()) => ({
  kind: "session-block", runId, projectId: "p", seq: seq(), ts,
  sessionId, block: { type: "text", text },
});
const toolResult = (runId, sessionId, toolCallId, result, ts = Date.now()) => ({
  kind: "session-tool-result", runId, projectId: "p", seq: seq(), ts,
  sessionId, toolCallId, name: "read_code", isError: false, result, truncated: false,
});
const runEnd = (runId, ts = Date.now()) => ({
  kind: "run-end", runId, projectId: "p", seq: seq(), ts,
  status: "completed", stoppedBecause: "done", durationMs: 1,
  counts: { rounds: 1, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, pending: 0 },
  findings: [],
});

test("budget: deltas are evicted across runs, oldest activity first; blocks survive", () => {
  const registry = new LiveRegistry({ maxBufferedChars: 1200, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x".repeat(50), now));
    emitRunEventForTest(delta("A", "s1", "x".repeat(700), now));
    emitRunEventForTest(block("A", "s1", "x".repeat(300), now + 100));
    // Run B pushes the total (1050 + 300) over the 1200 budget; A is the
    // older activity, so A's streaming delta is what goes.
    emitRunEventForTest(runStart("B", now + 200));
    emitRunEventForTest(sessionStart("B", "s2", "y".repeat(300), now + 200));

    const a = registry.snapshot("A");
    const kindsA = a.events.map((event) => event.kind);
    assert.ok(!kindsA.includes("session-delta"), "A's streaming delta is evicted");
    assert.ok(kindsA.includes("session-block"), "A's authoritative block survives");
    assert.ok(kindsA.includes("session-start"), "A's session structure survives");
    const b = registry.snapshot("B");
    assert.equal(b.events.filter((event) => event.kind === "session-start").length, 1, "younger run keeps its events");
  } finally {
    registry.dispose();
  }
});

test("budget: ended runs are dropped once deltas cannot free enough", () => {
  const registry = new LiveRegistry({ maxBufferedChars: 500, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x".repeat(200), now));
    emitRunEventForTest(runEnd("A", now));
    // Active run B alone exceeds the budget; no deltas anywhere to evict.
    emitRunEventForTest(runStart("B", now + 100));
    emitRunEventForTest(sessionStart("B", "s2", "y".repeat(400), now + 100));

    assert.equal(registry.snapshot("A"), null, "ended run dropped (durable record is on disk)");
    assert.notEqual(registry.snapshot("B"), null, "active run retained");
  } finally {
    registry.dispose();
  }
});

test("budget: last resort trims the front of an oversized active run", () => {
  const registry = new LiveRegistry({ maxBufferedChars: 300, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x".repeat(250), now));
    emitRunEventForTest(toolResult("A", "s1", "t1", "z".repeat(200), now + 50));

    const a = registry.snapshot("A");
    assert.notEqual(a, null, "run itself is never dropped while active");
    const kinds = a.events.map((event) => event.kind);
    assert.ok(!kinds.includes("session-start"), "oldest (largest) event trimmed from the front");
    assert.ok(kinds.includes("session-tool-result"), "newest event retained");
    // The registry keeps accepting events after trimming.
    emitRunEventForTest(delta("A", "s1", "fresh", now + 100));
    assert.ok(registry.snapshot("A").events.some((event) => event.kind === "session-delta"));
  } finally {
    registry.dispose();
  }
});

test("idle sweep frees ended runs without waiting for another event", async () => {
  const registry = new LiveRegistry({ endedRunGraceMs: 50, pruneIntervalMs: 20 });
  try {
    emitRunEventForTest(runStart("A"));
    emitRunEventForTest(sessionStart("A", "s1", "x".repeat(200)));
    emitRunEventForTest(runEnd("A"));
    assert.notEqual(registry.snapshot("A"), null, "inside the grace window");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(registry.snapshot("A"), null, "swept by the idle timer, no further events needed");
    assert.deepEqual(registry.activeRuns(), []);
  } finally {
    registry.dispose();
  }
});

// #70 regression: the replay copy must not spread-apply the buffer. A long
// audit buffers >125k events (mostly tiny deltas) well under the 32 MB char
// budget; push(...events) passed each one as a call argument and V8's stack
// overflowed, killing every SSE connection with a synchronous throw. The
// event-count cap is disabled here so the copy is still exercised at a size
// real registries no longer reach.
test("subscribe: replays a 200k-event buffer without stack overflow", () => {
  const registry = new LiveRegistry({ endedRunGraceMs: 60_000, pruneIntervalMs: 60_000, maxBufferedEventsPerRun: Infinity });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x", now));
    const DELTAS = 200_000;
    for (let i = 0; i < DELTAS; i += 1) {
      emitRunEventForTest(delta("A", "s1", "x", now));
    }

    const single = registry.subscribe("A", () => {});
    assert.equal(single.replay.length, DELTAS + 2, "single-run replay returns the full buffer");
    assert.equal(single.replay[0].kind, "run-start", "replay preserves emission order");
    assert.equal(single.replay[single.replay.length - 1].kind, "session-delta");
    single.unsubscribe();

    const all = registry.subscribe(null, () => {});
    assert.equal(all.replay.length, DELTAS + 2, "all-runs replay returns the full buffer, seq-sorted");
    all.unsubscribe();
  } finally {
    registry.dispose();
  }
});

// #70 follow-up: bound the buffered event count per run — the char budget
// alone let hundreds of thousands of tiny deltas pile up, making every SSE
// replay an unbounded burst for the serve loop and the joining client.
// Delta-heavy runs (the #70 shape) are bounded losslessly: consecutive
// same-session/same-type deltas coalesce into cumulative-text events, so a
// joining client still receives every character of streamed text.
test("event cap: coalescing bounds delta-heavy buffers without losing text", () => {
  const registry = new LiveRegistry({ maxBufferedEventsPerRun: 10, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x".repeat(10), now));
    const emitted = [];
    for (let i = 0; i < 20; i += 1) {
      const text = `d${i}`;
      emitted.push(text);
      emitRunEventForTest(delta("A", "s1", text, now));
    }
    emitRunEventForTest(block("A", "s1", "settled", now));

    const events = registry.snapshot("A").events;
    assert.ok(events.length <= 11, "buffer stays capped");
    const kinds = events.map((event) => event.kind);
    assert.ok(kinds.includes("run-start") && kinds.includes("session-start") && kinds.includes("session-block"),
      "run structure and the authoritative block survive");
    const deltaTexts = events.filter((event) => event.kind === "session-delta").map((event) => event.text);
    assert.equal(deltaTexts.join(""), emitted.join(""), "coalesced replay carries every streamed character");
    const lastDelta = events.filter((event) => event.kind === "session-delta").pop();
    assert.equal(lastDelta.text, "d19", "the newest raw tail keeps its own event");
  } finally {
    registry.dispose();
  }
});

// Sessions stream sequentially (the supervisor awaits one session at a
// time), so a session's deltas arrive as streaks: a text run, a thinking
// run, a text run... Coalescing must merge within a streak only — never
// across types — and preserve every character. (cap 10, batch 5: the pass
// triggers once the buffer passes cap+batch = 15.)
test("event cap: coalescing merges per streak, never across types", () => {
  const registry = new LiveRegistry({ maxBufferedEventsPerRun: 10, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x", now));
    const streak = (prefix, type, n) => Array.from({ length: n }, (_, i) => [`${prefix}${i}`, type]);
    for (const [text, type] of [
      ...streak("a", "text", 4), ...streak("b", "thinking", 4),
      ...streak("c", "text", 4), ...streak("d", "thinking", 4),
    ]) {
      emitRunEventForTest(delta("A", "s1", text, now, type));
    }

    const events = registry.snapshot("A").events;
    assert.ok(events.length <= 16, "buffer stays within the cap window");
    const deltas = events.filter((event) => event.kind === "session-delta");
    assert.deepEqual(deltas.map((event) => event.text),
      ["a0a1a2a3", "b0b1b2b3", "c0c1c2c3", "d0d1", "d2", "d3"],
      "the streaks before the last pass coalesce; the post-pass tail stays raw");
    assert.deepEqual(deltas.map((event) => event.deltaType),
      ["text", "thinking", "text", "thinking", "thinking", "thinking"],
      "thinking never bleeds into text streaks or vice versa");
    assert.deepEqual(deltas.map((event) => event.cumulative === true),
      [true, true, true, true, false, false],
      "coalesced events are marked cumulative; raw tail events are not");
    assert.equal(deltas.map((event) => event.text).join(""), "a0a1a2a3b0b1b2b3c0c1c2c3d0d1d2d3", "every character preserved");
  } finally {
    registry.dispose();
  }
});

// When deltas cannot satisfy the cap (tool-heavy runs), the oldest
// non-structural events go — but never the foldable skeleton: losing a
// session-end would pin that session as "running" forever on a joining
// client, since terminal state is only derived from the event stream.
test("event cap: without deltas the oldest non-structural events go, skeleton survives", () => {
  const registry = new LiveRegistry({ maxBufferedEventsPerRun: 5, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x".repeat(10), now));
    for (let i = 0; i < 6; i += 1) emitRunEventForTest(block("A", "s1", `b${i}`, now));
    emitRunEventForTest(sessionEnd("A", "s1", now));
    emitRunEventForTest(runEnd("A", now));

    const events = registry.snapshot("A").events;
    assert.ok(events.length <= 8, "buffer stays near the cap");
    assert.deepEqual(events.map((event) => event.kind),
      ["run-start", "session-start", "session-block", "session-end", "run-end"],
      "skeleton incl. terminal events survives; only the oldest blocks erode");
  } finally {
    registry.dispose();
  }
});

// A run at the cap must not pay a full-buffer eviction pass on every
// arriving event: unbatched eviction is O(cap) per event (O(n²) over a long
// run). The batch keeps it amortized O(1) — bounded wall time for 60k
// events at a 20k cap (the unbatched version takes orders of magnitude
// longer and blows this bound).
test("event cap: eviction at the cap is amortized, not per-event full passes", () => {
  const registry = new LiveRegistry({ maxBufferedEventsPerRun: 20_000, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x", now));
    const started = process.hrtime.bigint();
    for (let i = 0; i < 60_000; i += 1) emitRunEventForTest(delta("A", "s1", "x", now));
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    const events = registry.snapshot("A").events;
    assert.ok(events.length <= 20_001, "buffer stays capped");
    assert.ok(elapsedMs < 5_000, `60k events at a 20k cap buffer in ${Math.round(elapsedMs)}ms, not per-event full passes`);
  } finally {
    registry.dispose();
  }
});

// F-73 shape: a buffer sitting exactly at the cap whose tail is a
// mergeable streaming streak. A naive per-overage trigger pays an O(cap)
// coalesce pass on EVERY streak delta (the pass absorbs the overage, no
// eviction runs, the next delta re-triggers). The cap+batch trigger window
// keeps passes batched.
test("event cap: a streaming streak over an atom-heavy buffer stays amortized", () => {
  const registry = new LiveRegistry({ maxBufferedEventsPerRun: 20_000, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x", now));
    const started = process.hrtime.bigint();
    // 19997 alternating-type atoms: no two consecutive deltas can merge, and
    // with run-start/session-start the buffer holds exactly 19999 events —
    // one below the cap, nothing triggered yet.
    for (let i = 0; i < 19_997; i += 1) {
      emitRunEventForTest(delta("A", "s1", "x", now, i % 2 === 0 ? "text" : "thinking"));
    }
    // The streak: same type as the last atom (i=19996 is text), so every
    // pass coalesces the tail and lands back at exactly the cap.
    for (let i = 0; i < 40_000; i += 1) emitRunEventForTest(delta("A", "s1", "y", now));
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    const events = registry.snapshot("A").events;
    assert.ok(events.length <= 21_025, "buffer stays within the cap window");
    assert.ok(elapsedMs < 5_000, `60k events buffer in ${Math.round(elapsedMs)}ms, not a full pass per streak delta`);
  } finally {
    registry.dispose();
  }
});

// F-81: on a tool-heavy run past the cap, the delta eviction pass could
// reach the trailing streaming run and drop it wholesale mid-streak; the
// re-coalesced tail then started past what live clients already held, so a
// reconnect duplicated (or dropped) the overlap. The trailing delta run is
// the stream in flight and is never evicted — blocks erode instead.
test("event cap: the in-flight streaming tail is never evicted", () => {
  const registry = new LiveRegistry({ maxBufferedEventsPerRun: 10, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x".repeat(10), now));
    for (let i = 0; i < 8; i += 1) emitRunEventForTest(block("A", "s1", `b${i}`, now));
    // Alternating delta types: nothing coalesces, and the whole delta tail
    // is one contiguous in-flight run behind the 16-event trigger.
    for (const [text, type] of [["t0", "text"], ["k0", "thinking"], ["t1", "text"], ["k1", "thinking"], ["t2", "text"], ["k2", "thinking"]]) {
      emitRunEventForTest(delta("A", "s1", text, now, type));
    }

    const events = registry.snapshot("A").events;
    assert.ok(events.length <= 16, "buffer stays within the cap window");
    assert.deepEqual(events.map((event) => event.kind),
      ["run-start", "session-start", "session-delta", "session-delta", "session-delta", "session-delta", "session-delta", "session-delta"],
      "skeleton and every in-flight delta survive; blocks eroded instead");
    assert.deepEqual(events.filter((event) => event.kind === "session-delta").map((event) => event.text),
      ["t0", "k0", "t1", "k1", "t2", "k2"], "no mid-stream delta is lost or reordered");
  } finally {
    registry.dispose();
  }
});

// F-84: protecting the WHOLE trailing delta run made an alternating-type
// delta tail (nothing coalesces, no blocks to erode) undroppable — the cap
// silently stopped bounding and the buffer grew without limit again. The
// in-flight zone is bounded to 2×batch; older tail deltas are settled
// content and evict from the oldest end.
test("event cap: a non-coalescible delta tail cannot outgrow the cap", () => {
  const registry = new LiveRegistry({ maxBufferedEventsPerRun: 10, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    const now = Date.now();
    emitRunEventForTest(runStart("A", now));
    emitRunEventForTest(sessionStart("A", "s1", "x", now));
    // 14 alternating-type deltas: 16 events crosses the cap+batch trigger,
    // and with run+session-start there is nothing else to erode.
    for (let i = 0; i < 14; i += 1) {
      emitRunEventForTest(delta("A", "s1", `d${i}`, now, i % 2 === 0 ? "text" : "thinking"));
    }

    const events = registry.snapshot("A").events;
    assert.ok(events.length <= 15, `buffer stays within the cap window (${events.length})`);
    const deltas = events.filter((event) => event.kind === "session-delta");
    assert.equal(deltas[0].text, "d4", "oldest tail deltas evicted past the bounded in-flight zone");
    assert.equal(events[events.length - 1].text, "d13", "newest tail kept");
  } finally {
    registry.dispose();
  }
});

test("a slice session's position, the slice count and the retry marker reach the live session state (ADR 0027)", () => {
  const registry = new LiveRegistry({ maxBufferedChars: 10_000, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    emitRunEventForTest(runStart("S"));
    emitRunEventForTest({ ...sessionStart("S", "s1", "slice prompt"), slice: 2, sliceTotal: 3, sliceRetry: true });
    emitRunEventForTest(sessionStart("S", "s2", "any other prompt"));
    const sessions = registry.snapshot("S").sessions;
    assert.deepEqual(sessions.map(({ slice, sliceTotal, sliceRetry }) => [slice, sliceTotal, sliceRetry]), [[2, 3, true], [undefined, undefined, undefined]]);
    for (const key of ["slice", "sliceTotal", "sliceRetry"]) assert.equal(key in sessions[1], false, "a session that is not a slice's keeps its shape");
  } finally {
    registry.dispose();
  }
});

test("a coverage pass session's mark reaches the live session state (ADR 0025)", () => {
  const registry = new LiveRegistry({ maxBufferedChars: 10_000, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  try {
    emitRunEventForTest(runStart("S"));
    emitRunEventForTest({ ...sessionStart("S", "s1", "coverage pass prompt"), coveragePass: true });
    emitRunEventForTest(sessionStart("S", "s2", "discovery prompt"));
    const sessions = registry.snapshot("S").sessions;
    assert.deepEqual(sessions.map(({ coveragePass }) => coveragePass), [true, undefined]);
    assert.equal("coveragePass" in sessions[1], false, "a discovery session keeps its shape");
  } finally {
    registry.dispose();
  }
});

// --- ADR 0029: a resumed segment under the run's own id ---

test("a resumed segment resets the run's live state and continues its sequence", () => {
  const registry = new LiveRegistry({ endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  const runId = "resumed-run";
  try {
    emitRunEventForTest(runStart(runId));
    emitRunEventForTest(sessionStart(runId, "s1", "prompt"));
    emitRunEventForTest(runEnd(runId));
    const first = registry.snapshot(runId);
    assert.equal(first.end.status, "completed");
    assert.equal(first.sessions.length, 1);
    const lastSeq = first.events.at(-1).seq;

    const delivered = [];
    const { unsubscribe } = registry.subscribe(runId, (event) => delivered.push(event));
    // The resumed segment starts its own sink: seq begins at 1 again.
    emitRunEventForTest({ ...runStart(runId), seq: 1 });
    emitRunEventForTest({ ...sessionStart(runId, "s2", "prompt"), seq: 2 });

    const resumed = registry.snapshot(runId);
    assert.equal(resumed.end, null, "the run is running again: the ended record is not its state");
    assert.equal(resumed.sessions.length, 1);
    assert.equal(resumed.sessions[0].sessionId, "s2", "the previous segment's sessions are not carried into the new one");
    assert.deepEqual(resumed.events.map((event) => event.seq), [lastSeq + 1, lastSeq + 2], "the new segment's sequence continues past the old one");
    assert.deepEqual(delivered.map((event) => event.seq), [lastSeq + 1, lastSeq + 2], "live delivery speaks the same shifted sequence as replay");
    assert.equal(registry.activeRuns().some((run) => run.runId === runId), true, "the run is listed as active again");
    unsubscribe();
  } finally {
    registry.dispose();
  }
});

test("a resumed segment continues its sequence past an ended segment the grace has already evicted (ADR 0029, dogfood F-325)", async () => {
  const registry = new LiveRegistry({ endedRunGraceMs: 20, pruneIntervalMs: 10 });
  const runId = "resumed-after-eviction";
  try {
    // The segment that ended, and a page that folded it and is still open on the run.
    const delivered = [];
    const { unsubscribe } = registry.subscribe(runId, (event) => delivered.push(event));
    emitRunEventForTest(runStart(runId));
    emitRunEventForTest(sessionStart(runId, "s1", "prompt"));
    emitRunEventForTest(runEnd(runId));
    const lastSeq = delivered.at(-1).seq;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(registry.has(runId), false, "the ended segment's buffer is gone with the grace");

    // The segment that continues the run starts its own sink: seq begins at 1 again.
    emitRunEventForTest({ ...runStart(runId), seq: 1 });
    emitRunEventForTest({ ...sessionStart(runId, "s2", "prompt"), seq: 2 });

    assert.deepEqual(delivered.slice(3).map((event) => event.seq), [lastSeq + 1, lastSeq + 2], "it lands past what the page folded — not at 1 and 2, which the page would drop as seen");
    assert.deepEqual(registry.snapshot(runId).events.map((event) => event.seq), [lastSeq + 1, lastSeq + 2], "and the replay a later connection gets says the same");
    unsubscribe();
  } finally {
    registry.dispose();
  }
});

test("a resumed segment continues past the seq its segment reached once the budget has dropped the event that carried it (ADR 0029, dogfood F-399)", () => {
  const registry = new LiveRegistry({ maxBufferedChars: 500, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  const runId = "resumed-after-budget";
  try {
    // A page folded the run up to its last delta, and the run is still held:
    // no run-end reached this process.
    const delivered = [];
    const { unsubscribe } = registry.subscribe(runId, (event) => delivered.push(event));
    const now = Date.now();
    emitRunEventForTest(runStart(runId, now));
    emitRunEventForTest(sessionStart(runId, "s1", "x".repeat(300), now));
    emitRunEventForTest(delta(runId, "s1", "d".repeat(200), now));
    const lastSeq = delivered.at(-1).seq;

    // Another run overflows the budget: the delta goes first, then the rest
    // from the front — the buffer no longer reaches the segment's last seq.
    emitRunEventForTest(runStart("other", now + 100));
    emitRunEventForTest(sessionStart("other", "s2", "y".repeat(400), now + 100));
    assert.deepEqual(registry.snapshot(runId).events, [], "nothing left of what the page folded");
    assert.equal(registry.has(runId), true, "the run itself is still held");

    // The segment that continues the run starts its own sink: seq begins at 1 again.
    emitRunEventForTest({ ...runStart(runId), seq: 1 });
    emitRunEventForTest({ ...sessionStart(runId, "s2", "prompt"), seq: 2 });

    assert.deepEqual(delivered.slice(3).map((event) => event.seq), [lastSeq + 1, lastSeq + 2], "it lands past what the page folded — not at 1 and 2, which the page would drop as seen");
    assert.deepEqual(registry.snapshot(runId).events.map((event) => event.seq), [lastSeq + 1, lastSeq + 2], "and the replay a later connection gets says the same");
    assert.equal("lastSeq" in registry.snapshot(runId), false, "the base is the server's own bookkeeping: a client's view does not carry it");
    unsubscribe();
  } finally {
    registry.dispose();
  }
});

test("the base of a run still held is not the one the cap evicts — a resumed segment goes on landing past what its pages folded (ADR 0029, dogfood F-435)", () => {
  // A budget one prompt overflows: each ended run is dropped as the next one's prompt arrives, and its base remembered.
  const registry = new LiveRegistry({ maxBufferedChars: 10, endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  const runId = "resumed-under-the-cap";
  try {
    const delivered = [];
    const { unsubscribe } = registry.subscribe(runId, (event) => delivered.push(event));
    emitRunEventForTest(runStart(runId));
    emitRunEventForTest(sessionStart(runId, "s1", "x".repeat(20)));
    emitRunEventForTest(runEnd(runId));
    const endedSeq = delivered.at(-1).seq;
    // The segment that continues the run is running: its base is seated with its `run-start`.
    emitRunEventForTest({ ...runStart(runId), seq: 1 });
    assert.equal(delivered.at(-1).seq, endedSeq + 1);

    // Then as many other runs end as the registry keeps bases for.
    for (let index = 0; index < 4_100; index += 1) {
      emitRunEventForTest(runStart(`other-${index}`));
      emitRunEventForTest(sessionStart(`other-${index}`, "s", "y".repeat(20)));
      emitRunEventForTest(runEnd(`other-${index}`));
    }
    assert.equal(registry.has(runId), true, "the resumed segment is still running, and still held");

    // Its next event still lands past what its pages folded.
    emitRunEventForTest({ ...delta(runId, "s1", "after"), seq: 2 });
    assert.equal(delivered.at(-1).seq, endedSeq + 2, "shifted by a base that stayed");
    unsubscribe();
  } finally {
    registry.dispose();
  }
});

test("a subscriber hears the event as the buffer stored it when the same emit drops its run — the shift is not read again from the base the drop moved (ADR 0029, dogfood F-463)", () => {
  const registry = new LiveRegistry({ endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  const runId = "ended-over-the-cap";
  try {
    // As many other runs held as the registry tracks: when this one ends, the prune that follows the end drops it — and writes its highest seq as its base.
    for (let index = 0; index < 8; index += 1) emitRunEventForTest(runStart(`held-${index}`));
    const delivered = [];
    const { unsubscribe } = registry.subscribe(runId, (event) => delivered.push(event));
    emitRunEventForTest(runStart(runId));
    emitRunEventForTest(sessionStart(runId, "s1", "x"));
    const end = runEnd(runId);
    emitRunEventForTest(end);
    assert.equal(registry.has(runId), false, "dropped as it ended: nine runs were held, eight are kept");
    assert.equal(delivered.at(-1).seq, end.seq, "delivered at the seq it was stored with, not shifted again by the base its own drop wrote");
    // The segment that continues the run lands past it — for the page that heard the end, as for a connection opened after it.
    emitRunEventForTest({ ...runStart(runId), seq: 1 });
    assert.equal(delivered.at(-1).seq, end.seq + 1);
    unsubscribe();
  } finally {
    registry.dispose();
  }
});

test("a run the registry does not hold: has() says so, and a subscriber hears the segment that starts it", () => {
  const registry = new LiveRegistry({ endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  const runId = "stopped-run";
  try {
    assert.equal(registry.has(runId), false);
    const delivered = [];
    const { replay, unsubscribe } = registry.subscribe(runId, (event) => delivered.push(event));
    assert.deepEqual(replay, [], "nothing to replay for a run this process never saw");
    emitRunEventForTest(runStart(runId));
    assert.equal(registry.has(runId), true);
    assert.deepEqual(delivered.map((event) => event.kind), ["run-start"], "a subscriber is told of the first event: nothing is lost between subscribing and the start");
    unsubscribe();
    emitRunEventForTest(runEnd(runId));
    assert.equal(registry.has(runId), true, "an ended run stays held — replayable — through its grace");
  } finally {
    registry.dispose();
  }
});

test("a resumed segment reaches a subscriber past the ended segment's sequence, whatever its sink narrates before the start (ADR 0029)", () => {
  const registry = new LiveRegistry({ endedRunGraceMs: 60_000, pruneIntervalMs: 60_000 });
  const runId = "resumed-with-narration";
  const counts = { rounds: 1, candidates: 1, confirmed: 0, rejected: 0, uncertain: 0, pending: 1 };
  try {
    const first = createRunEventSink(runId, "p");
    first.runStarted({ mode: "change", base: null, head: "h", model: null });
    first.progress({ phase: "round-end", round: 1, message: "round 1" });
    first.runEnded({ status: "incomplete", stoppedBecause: "max rounds reached (1)", durationMs: 5, counts, findings: [] });
    const lastSeq = registry.snapshot(runId).events.at(-1).seq;

    const delivered = [];
    const { replay, unsubscribe } = registry.subscribe(runId, (event) => delivered.push(event));
    assert.deepEqual(replay.map((event) => event.seq), [1, 2, 3], "the ended segment is replayed as it happened");

    // The resumed segment's sink, used the way the supervisor uses it: narration first, the start once the run is reopened.
    const second = createRunEventSink(runId, "p");
    second.progress({ phase: "info", message: "transcripts: /state/transcripts/" + runId });
    second.runStarted({ mode: "change", base: null, head: "h", model: null });
    second.progress({ phase: "round-start", round: 2, message: "review round 2 (pending verification)" });

    assert.deepEqual(delivered.map((event) => `${event.kind}#${event.seq}`), [`run-start#${lastSeq + 1}`, `progress#${lastSeq + 2}`, `progress#${lastSeq + 3}`], "every event of the resumed segment lands past what the subscriber already folded — none is dropped as seen");
    assert.equal(delivered[1].message, "transcripts: /state/transcripts/" + runId, "the line narrated before the start follows the start");
    assert.equal(registry.snapshot(runId).end, null, "the run is running again");
    unsubscribe();
  } finally {
    registry.dispose();
  }
});
