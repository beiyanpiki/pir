import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createRunEventSink,
  hasRunEventListeners,
  onRunEvent,
  RUN_HEARTBEAT_INTERVAL_MS,
  writeRunManifest,
} from "../../dist/observability/run-events.js";

/** A sink the way the supervisor uses one: started. What precedes the start is held for it (ADR 0029). */
function startedSink(runId, projectId, hooks) {
  const sink = createRunEventSink(runId, projectId, hooks);
  sink.runStarted({ mode: "change", base: null, head: "h", model: null });
  return sink;
}

test("bus: listeners receive events, unsubscribe stops delivery, observer errors are swallowed", () => {
  assert.equal(hasRunEventListeners(), false);
  const received = [];
  const unsubscribe = onRunEvent((event) => received.push(event));
  const unsubscribeThrowing = onRunEvent(() => {
    throw new Error("observer must not break the review");
  });
  assert.equal(hasRunEventListeners(), true);

  const sink = createRunEventSink("run-1", "project-1");
  sink.runStarted({ mode: "change", base: "b", head: "h", model: null });
  sink.runEnded({ status: "completed", stoppedBecause: "done", durationMs: 5, counts: {
    rounds: 1, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, pending: 0,
  }, findings: [] });

  unsubscribe();
  unsubscribeThrowing();
  assert.equal(hasRunEventListeners(), false);
  assert.equal(received.length, 2);
  assert.equal(received[0].kind, "run-start");
  assert.equal(received[0].runId, "run-1");
  assert.equal(received[0].projectId, "project-1");
  assert.equal(received[0].seq, 1);
  assert.equal(received[1].kind, "run-end");
  assert.ok(received[1].seq > received[0].seq, "sequence numbers increase");

  // After unsubscribe nothing is delivered.
  sink.progress({ phase: "info", message: "ignored" });
  assert.equal(received.length, 2);
});

test("session emitter reduces SDK events to deltas, blocks and tool results", () => {
  const received = [];
  const unsubscribe = onRunEvent((event) => { if (event.kind !== "run-start") received.push(event); });
  try {
    const sink = startedSink("run-2", "project-1");
    const session = sink.session({ sessionKind: "reviewer", role: "code reviewer", model: "prov/m", round: 1 });
    session.sessionStarted("the rendered prompt");

    // Streaming deltas: only thinking_delta / text_delta survive.
    session.sdkEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hm" } });
    session.sdkEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });
    session.sdkEvent({ type: "message_update", assistantMessageEvent: { type: "text_start" } });

    // message_end on an assistant message yields one block per content item;
    // non-assistant messages are dropped.
    session.sdkEvent({ type: "message_end", message: { role: "assistant", content: [
      { type: "thinking", thinking: "full thinking" },
      { type: "text", text: "full text" },
      { type: "toolCall", id: "tc-1", name: "read_code", arguments: { path: "a.ts" } },
    ] } });
    session.sdkEvent({ type: "message_end", message: { role: "user", content: "prompt again" } });

    // Tool results are stringified and capped.
    session.sdkEvent({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read_code", result: { lines: ["x"] }, isError: false });
    session.sdkEvent({ type: "agent_start" });
    session.sdkEvent({ type: "compaction_start", reason: "threshold" });

    session.sessionEnded(undefined, { inputTokens: 1, outputTokens: 2 });

    const kinds = received.map((event) => event.kind);
    assert.deepEqual(kinds, [
      "session-start", "session-delta", "session-delta", "session-block", "session-block", "session-block",
      "session-tool-result", "progress", "session-end",
    ]);
    const start = received[0];
    assert.equal(start.sessionKind, "reviewer");
    assert.equal(start.prompt, "the rendered prompt");
    assert.match(start.sessionId, /^reviewer-1-/);
    assert.equal(received[1].deltaType, "thinking");
    assert.equal(received[2].deltaType, "text");
    assert.deepEqual(received[3].block, { type: "thinking", text: "full thinking" });
    assert.deepEqual(received[5].block, { type: "toolCall", id: "tc-1", name: "read_code", arguments: { path: "a.ts" } });
    assert.equal(received[6].result, '{\n  "lines": [\n    "x"\n  ]\n}');
    assert.equal(received[6].truncated, false);
    assert.equal(received[7].phase, "info");
    assert.match(received[7].message, /compaction/);
    assert.equal(received[8].usage.outputTokens, 2);
  } finally {
    unsubscribe();
  }
});

test("tool results unwrap the MCP execution envelope so live matches the transcript", () => {
  const received = [];
  const unsubscribe = onRunEvent((event) => { if (event.kind !== "run-start") received.push(event); });
  try {
    const sink = startedSink("run-env", "project-1");
    const session = sink.session({ sessionKind: "reviewer", role: "code reviewer", model: "prov/m" });

    // adaptTool's execution result shape: {content, details, terminate}.
    session.sdkEvent({
      type: "tool_execution_end", toolCallId: "tc-1", toolName: "get_change", isError: false,
      result: { content: [{ type: "text", text: '## "src/a.ts" [src/a.ts] (+1/-1)' }], details: undefined, terminate: undefined },
    });
    // Multiple text blocks join with newlines; non-text blocks contribute nothing.
    session.sdkEvent({
      type: "tool_execution_end", toolCallId: "tc-2", toolName: "find", isError: false,
      result: { content: [{ type: "text", text: "one" }, { type: "image", data: "…" }, { type: "text", text: "two" }] },
    });
    // An envelope without text blocks reduces to the empty string, like the transcript view.
    session.sdkEvent({
      type: "tool_execution_end", toolCallId: "tc-3", toolName: "read_code", isError: false,
      result: { content: [] },
    });
    // Objects that are not execution envelopes keep the JSON fallback.
    session.sdkEvent({
      type: "tool_execution_end", toolCallId: "tc-4", toolName: "read_code", isError: false,
      result: { lines: ["x"] },
    });

    const results = received.filter((event) => event.kind === "session-tool-result");
    assert.equal(results.length, 4);
    assert.equal(results[0].result, '## "src/a.ts" [src/a.ts] (+1/-1)');
    assert.equal(results[1].result, "one\ntwo");
    assert.equal(results[2].result, "");
    assert.equal(results[3].result, '{\n  "lines": [\n    "x"\n  ]\n}');
  } finally {
    unsubscribe();
  }
});

test("session emitter caps oversized tool results and tombstones never-started sessions", () => {
  const received = [];
  const unsubscribe = onRunEvent((event) => { if (event.kind !== "run-start") received.push(event); });
  try {
    const sink = startedSink("run-3", "project-1");
    const session = sink.session({ sessionKind: "verifier", role: "finding verifier", displayId: "F-1" });
    session.sdkEvent({ type: "tool_execution_end", toolCallId: "tc-big", toolName: "read_code", result: "x".repeat(200 * 1024), isError: true });
    const big = received.find((event) => event.kind === "session-tool-result");
    assert.equal(big.truncated, true);
    assert.equal(big.isError, true);
    assert.ok(big.result.length < 200 * 1024);
    assert.ok(big.result.endsWith("…[truncated]"));

    // sessionEnded without sessionStarted emits a start tombstone with an empty prompt.
    session.sessionEnded("factory exploded");
    const kinds = received.map((event) => event.kind);
    assert.deepEqual(kinds, ["session-tool-result", "session-start", "session-end"]);
    assert.equal(received[1].prompt, "");
    assert.equal(received[2].error, "factory exploded");
  } finally {
    unsubscribe();
  }
});

test("writeRunManifest writes run.json next to transcripts and is a no-op without a dir", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pir-run-manifest-"));
  try {
    const dir = path.join(root, "transcripts", "run-9");
    writeRunManifest(dir, {
      schemaVersion: 1, runId: "run-9", projectId: "project-1", mode: "change", status: "completed",
      base: "b", head: "h", model: null, verifierModel: null, startedAt: 1, finishedAt: 2, stoppedBecause: "done",
      incomplete: false, runVerdict: "correct", maxFindings: 10, rounds: [], plugins: [], sessions: [],
      durationMs: 1, estimatedTokens: 0,
    });
    const file = path.join(dir, "run.json");
    assert.ok(existsSync(file));
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(parsed.runId, "run-9");
    assert.equal(parsed.schemaVersion, 1);

    // No transcript dir -> no throw, no file.
    writeRunManifest(undefined, { runId: "x" });
    assert.ok(!existsSync(path.join(root, "nope")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("session events carry the finder angle (angle fan-out, dogfood F-129)", () => {
  const received = [];
  const sink = startedSink("run-a", "proj-1");
  const unsubscribe = onRunEvent((event) => received.push(event));
  try {
    const emitter = sink.session({ sessionKind: "reviewer", role: "code reviewer", round: 1, angle: "security" });
    emitter.sessionStarted("prompt");
    emitter.sessionEnded();
    const start = received.find((event) => event.kind === "session-start");
    assert.equal(start.angle, "security");
  } finally {
    unsubscribe();
  }
});

test("session starts expose only the transcript basename, including factory failures", () => {
  const received = [];
  const sink = startedSink("run-file", "proj-1");
  const unsubscribe = onRunEvent((event) => received.push(event));
  try {
    sink.session({ sessionKind: "reviewer", role: "code reviewer", transcriptFile: "reviewer-r1.json" }).sessionStarted("prompt");
    sink.session({ sessionKind: "verifier", role: "finding verifier", transcriptFile: "verifier-r1-F-1.json" }).sessionEnded("factory failed");
    assert.deepEqual(received.filter((event) => event.kind === "session-start").map((event) => event.transcriptFile), [
      "reviewer-r1.json", "verifier-r1-F-1.json",
    ]);
  } finally {
    unsubscribe();
  }
});

test("line-corrected events carry both ranges on the emitting session (snippet anchoring)", () => {
  const received = [];
  const sink = startedSink("run-b2", "project-1");
  const unsubscribe = onRunEvent((event) => received.push(event));
  try {
    const session = sink.session({ sessionKind: "reviewer", role: "code reviewer", round: 1 });
    session.sessionStarted("prompt");
    session.lineCorrected({ displayId: "F-101", path: "src/total.ts", originalStartLine: 4, originalEndLine: 6, startLine: 10, endLine: 12 });
    session.lineCorrected({ displayId: "F-101", path: "src/total.ts", originalStartLine: 30, startLine: 8 });

    const events = received.filter((event) => event.kind === "line-corrected");
    assert.equal(events.length, 2);
    assert.match(events[0].sessionId, /^reviewer-1-/);
    assert.equal(events[0].displayId, "F-101");
    assert.equal(events[0].path, "src/total.ts");
    assert.equal(events[0].originalStartLine, 4);
    assert.equal(events[0].originalEndLine, 6);
    assert.equal(events[0].startLine, 10);
    assert.equal(events[0].endLine, 12);
    assert.ok(events[1].seq > events[0].seq, "sequence numbers increase");
    assert.ok(!("endLine" in events[1]) && !("originalEndLine" in events[1]), "single-line corrections omit the ends");
  } finally {
    unsubscribe();
  }
});

test("session events carry a slice session's position, the slice count and the retry marker (ADR 0027)", () => {
  const received = [];
  const sink = startedSink("run-slice", "proj-1");
  const unsubscribe = onRunEvent((event) => received.push(event));
  try {
    sink.session({ sessionKind: "reviewer", role: "code reviewer", round: 1, slice: 2, sliceTotal: 3, sliceRetry: true }).sessionStarted("prompt");
    sink.session({ sessionKind: "reviewer", role: "code reviewer", round: 1, slice: 3, sliceTotal: 3 }).sessionStarted("prompt");
    sink.session({ sessionKind: "reviewer", role: "code reviewer", round: 1 }).sessionStarted("prompt");
    const starts = received.filter((event) => event.kind === "session-start");
    assert.deepEqual(starts.map(({ slice, sliceTotal, sliceRetry }) => [slice, sliceTotal, sliceRetry]), [[2, 3, true], [3, 3, undefined], [undefined, undefined, undefined]]);
    // A session that is not a slice's carries none of the three keys: its event is shaped exactly as before.
    for (const key of ["slice", "sliceTotal", "sliceRetry"]) assert.equal(key in starts[2], false, key);
  } finally {
    unsubscribe();
  }
});

test("session events carry the coverage pass mark (ADR 0025)", () => {
  const received = [];
  const sink = startedSink("run-pass", "proj-1");
  const unsubscribe = onRunEvent((event) => received.push(event));
  try {
    sink.session({ sessionKind: "reviewer", role: "code reviewer", round: 2, coveragePass: true }).sessionStarted("prompt");
    sink.session({ sessionKind: "reviewer", role: "code reviewer", round: 2 }).sessionStarted("prompt");
    const starts = received.filter((event) => event.kind === "session-start");
    assert.deepEqual(starts.map(({ coveragePass }) => coveragePass), [true, undefined]);
    assert.equal("coveragePass" in starts[1], false, "a discovery session's start keeps its shape");
    // A session that never started still tombstones with its mark.
    sink.session({ sessionKind: "reviewer", role: "code reviewer", coveragePass: true }).sessionEnded("factory failed");
    const tombstone = received.filter((event) => event.kind === "session-start").at(-1);
    assert.equal(tombstone.coveragePass, true);
  } finally {
    unsubscribe();
  }
});

test("sink heartbeat: onHeartbeat beats at most once per interval while events flow, and a throwing hook never fails the review", (t) => {
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });

  let beats = 0;
  const sink = createRunEventSink("run-heartbeat", "proj-1", { onHeartbeat: () => { beats += 1; } });
  const counts = { rounds: 0, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, pending: 0 };
  sink.runStarted({ mode: "change", base: "b", head: "h", model: null });
  assert.equal(beats, 0, "the run row is written when the run starts; there is nothing to keep alive yet");

  // Any event beats, none more often than the interval: a long session streaming deltas is exactly the case the round-end heartbeat misses.
  sink.progress({ phase: "info", message: "one" });
  const session = sink.session({ sessionKind: "reviewer", role: "code reviewer", model: null, round: 1 });
  session.sessionStarted("prompt");
  session.sdkEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
  session.sdkEvent({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: "ok" });
  session.lineCorrected({ displayId: "F-101", path: "src/a.ts", originalStartLine: 3, startLine: 4 });
  assert.equal(beats, 1);

  now += RUN_HEARTBEAT_INTERVAL_MS - 1;
  session.sdkEvent({ type: "tool_execution_end", toolCallId: "c2", toolName: "read", result: "ok" });
  assert.equal(beats, 1, "inside the interval nothing beats");
  now += 1;
  session.sdkEvent({ type: "tool_execution_end", toolCallId: "c3", toolName: "read", result: "ok" });
  assert.equal(beats, 2, "the first event after the interval does");

  now += RUN_HEARTBEAT_INTERVAL_MS;
  session.sessionEnded();
  assert.equal(beats, 3, "a session ending counts as progress");
  now += RUN_HEARTBEAT_INTERVAL_MS;
  sink.runEnded({ status: "completed", stoppedBecause: "done", durationMs: 5, counts, findings: [] });
  assert.equal(beats, 3, "the run's end is the terminal path's own write of the run row; the sink adds no beat for it");

  // An observer must never fail the review it observes — here too.
  const throwing = createRunEventSink("run-heartbeat-2", "proj-1", { onHeartbeat: () => { throw new Error("observer broke"); } });
  assert.doesNotThrow(() => throwing.progress({ phase: "info", message: "still observed" }));
  assert.doesNotThrow(() => createRunEventSink("run-heartbeat-3", "proj-1").progress({ phase: "info", message: "no hook, no heartbeat" }));
});

test("a sink holds what precedes its run-start: the start is its first event and the rest follow it in order (ADR 0029)", () => {
  const received = [];
  const unsubscribe = onRunEvent((event) => received.push(event));
  try {
    const sink = createRunEventSink("run-held", "project-1");
    // What the supervisor narrates while a resumed run is resolved — lines a refused resume emits too.
    sink.progress({ phase: "info", message: "transcripts: /state/transcripts/run-held" });
    sink.progress({ phase: "info", message: "resuming run run-held (segment 1)" });
    assert.deepEqual(received, [], "nothing reaches the bus before the run starts");

    sink.runStarted({ mode: "change", base: "b", head: "h", model: null });
    sink.progress({ phase: "round-start", round: 2, message: "review round 2 (pending verification)" });
    assert.deepEqual(received.map((event) => `${event.kind}:${event.seq}`), ["run-start:1", "progress:2", "progress:3", "progress:4"], "one sequence, the start first, the held lines after it in their order");
    assert.equal(received[1].message, "transcripts: /state/transcripts/run-held");
    assert.equal(received[2].message, "resuming run run-held (segment 1)");
    assert.equal(received[3].phase, "round-start");
  } finally {
    unsubscribe();
  }
});

test("a sink that ends without ever starting emits what it held, then its end", () => {
  const received = [];
  const unsubscribe = onRunEvent((event) => received.push(event));
  try {
    const sink = createRunEventSink("run-unstarted", "project-1");
    sink.progress({ phase: "info", message: "a line before anything" });
    sink.runEnded({ status: "failed", stoppedBecause: "error", durationMs: 1, counts: {
      rounds: 0, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, pending: 0,
    }, findings: [] });
    assert.deepEqual(received.map((event) => event.kind), ["progress", "run-end"]);
  } finally {
    unsubscribe();
  }
});
