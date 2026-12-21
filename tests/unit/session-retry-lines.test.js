import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SettingsManager, createAgentSession } from "@earendil-works/pi-coding-agent";
// pi-ai is pi-coding-agent's own dependency, not one of pir's: no production code imports it.
// These tests do, to answer a model request without a model. Nothing here creates a ModelRuntime,
// reads auth, or opens a connection: the runtime is a closed fake, and any other access throws.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { PiSessionFactory } from "../../dist/agents/session-factory.js";
import { createRunEventSink, describeSessionRetry, hasRunEventListeners, onRunEvent } from "../../dist/observability/run-events.js";

/**
 * ADR 0028: every retry is one bounded progress line. The mapping is tested on its own and
 * through whole sessions whose only stand-in is the model response: pir's factory, the SDK's
 * session, the event tap and the settings are the shipped ones.
 */

/**
 * A temp directory of this file's own. Every real session below makes a `pir-session-*` directory
 * in the temp directory, test files run in parallel processes and share that directory, and
 * session-factory.test.js compares its `pir-session-*` entries across a session of its own: a
 * session created here at the wrong moment failed that test in CI. os.tmpdir() reads the
 * environment on every call, so the shipped factory needs no test seam for this.
 */
const ownTmp = mkdtempSync(path.join(tmpdir(), "pir-retry-lines-"));
for (const key of ["TMPDIR", "TMP", "TEMP"]) process.env[key] = ownTmp;
process.on("exit", () => rmSync(ownTmp, { recursive: true, force: true }));
const sessionDirs = () => readdirSync(ownTmp).filter((name) => name.startsWith("pir-session-"));

const model = {
  id: "test-model", name: "Offline test model", provider: "offline-test",
  api: "openai-completions", baseUrl: "https://invalid.invalid", reasoning: true,
  input: ["text"], contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const modelSpec = `${model.provider}/${model.id}`;

/** The error that failed a reviewer started beside eight concurrent sessions (Z.ai code 1302). */
const RATE_LIMIT = '429 {"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}';
/** Z.ai's plan usage limit, sent as HTTP 429 like a rate limit; the SDK keys on the code. */
const PLAN_LIMIT = '429 {"code":"1308","message":"usage limit of the plan reached"}';
const INSUFFICIENT_QUOTA = "429 You exceeded your current quota, please check your plan and billing details. (insufficient_quota)";
const PROMPT = "Review the supplied change.";

const ALL_RETRIES = [1, 2, 3, 4, 5];
const scheduled = (overrides = {}) => ({ type: "auto_retry_start", attempt: 1, maxAttempts: 5, delayMs: 10_000, errorMessage: RATE_LIMIT, ...overrides });
const gaveUp = (overrides = {}) => ({ type: "auto_retry_end", success: false, attempt: 5, finalError: RATE_LIMIT, ...overrides });
/** The line of a scheduled retry in a reviewer session, for a wait the fast twin shortened. */
const retryLine = (attempt) => `model request in reviewer session failed; retry ${attempt} of 5 in <1s: ${RATE_LIMIT}`;
const summaryLine = (attempt) => `context summary in reviewer session failed; retry ${attempt} of 5 in <1s: ${RATE_LIMIT}`;

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const failed = (errorMessage) => ({
  role: "assistant", provider: model.provider, model: model.id, api: model.api,
  stopReason: "error", errorMessage, content: [], usage, timestamp: 0,
});
const answered = (text) => ({
  role: "assistant", provider: model.provider, model: model.id, api: model.api,
  stopReason: "stop", content: [{ type: "text", text }], usage, timestamp: 0,
});
/** One finished model response in the shape the SDK's stream hands to its agent loop. */
function responseStream(message) {
  const stream = createAssistantMessageEventStream();
  stream.push(message.stopReason === "error"
    ? { type: "error", reason: "error", error: message }
    : { type: "done", reason: "stop", message });
  return stream;
}

/** The shipped policy with its waits shrunk to a millisecond: the same budget, a fast test. */
function fastRetryTwin(manager, extra = {}) {
  return SettingsManager.inMemory({
    ...manager.getGlobalSettings(),
    retry: { ...manager.getRetrySettings(), baseDelayMs: 1, maxAgentDelayMs: 1 },
    ...extra,
  }, { projectTrusted: false });
}

/**
 * pir's real session path with only the model swapped out: PiSessionFactory, the SDK session,
 * the event tap and the settings are the shipped ones, and the runtime's `streamSimple` answers
 * from a script instead. The last scripted response repeats, so a one-element script never recovers.
 */
function offlineSessions(responses, { shortenWaits = true, extraSettings, onSession } = {}) {
  const calls = [];
  const sdkRuntime = new Proxy({
    getModels: () => [model],
    hasConfiguredAuth: () => true,
  }, {
    get(target, key) {
      if (key === "then") return undefined;
      if (key === "streamSimple") return (_model, context) => {
        const scripted = responses[Math.min(calls.length, responses.length - 1)];
        calls.push(context.messages.filter((message) => message.role === "user").map((message) => message.content));
        return responseStream(scripted);
      };
      if (key in target) return target[key];
      throw new Error(`Unexpected model/auth access in offline test: ${String(key)}`);
    },
  });
  const sessions = new PiSessionFactory({
    createModelRuntime: async () => sdkRuntime,
    readStartupModel: () => ({ modelSpec, thinking: "off" }),
    createAgentSession: async (options) => {
      const session = shortenWaits ? { ...options, settingsManager: fastRetryTwin(options.settingsManager, extraSettings) } : options;
      const result = await createAgentSession(session);
      onSession?.(result.session);
      return result;
    },
  });
  return { sessions, calls };
}

/** A reviewer session wired the way the reviewer wires one: SDK events go to a run sink. */
async function tappedSession(sessions, runId, observe) {
  const lines = [];
  const events = [];
  const unsubscribe = onRunEvent((event) => events.push(event));
  const emitterSink = createRunEventSink(runId, "project-1", { onInfo: (line) => lines.push(line) });
  emitterSink.runStarted({ mode: "change", base: null, head: "h", model: null });
  const emitter = emitterSink
    .session({ sessionKind: "reviewer", role: "code reviewer", model: modelSpec });
  const handle = await sessions.createSession({
    cwd: process.cwd(), systemRole: "code reviewer", builtinTools: ["read", "grep", "find", "ls"], tools: [], model: modelSpec,
    onEvent: (event) => { emitter.sdkEvent(event); observe?.(event); },
  });
  return {
    handle, lines, events, emitter,
    progress: () => events.filter((event) => event.kind === "progress").map((event) => [event.phase, event.message]),
    dispose: () => { handle.dispose(); unsubscribe(); },
  };
}

/** One scripted prompt through a fresh reviewer session. */
async function runScripted(responses, { observe, ...options } = {}) {
  const { sessions, calls } = offlineSessions(responses, options);
  const run = await tappedSession(sessions, "run-retry", observe);
  try {
    run.emitter.sessionStarted(PROMPT);
    const startedAt = Date.now();
    await run.handle.prompt(PROMPT);
    return {
      calls, lines: run.lines, progress: run.progress(), events: run.events, elapsedMs: Date.now() - startedAt,
      text: run.handle.getLastAssistantText(),
      error: run.handle.getLastAssistantError(),
    };
  } finally {
    run.dispose();
  }
}

const oneTurn = () => [[{ type: "text", text: PROMPT }]];

test("a real session retries a transient error and continues without sending the turn again", async () => {
  const run = await runScripted([failed(RATE_LIMIT), failed(RATE_LIMIT), answered("recovered")]);
  // The turn is on the wire once per request: the SDK retries the model call, not the prompt.
  assert.deepEqual(run.calls, [oneTurn(), oneTurn(), oneTurn()]);
  assert.equal(run.text, "recovered");
  assert.equal(run.error, undefined);
  // One line per retry reaches both the caller's progress channel and the live bus. A session that
  // recovers adds nothing: its next line is whatever the review does next.
  assert.deepEqual(run.lines, ALL_RETRIES.slice(0, 2).map(retryLine));
  assert.deepEqual(run.progress, run.lines.map((line) => ["info", line]));
  const sequence = run.events.map((event) => event.seq);
  assert.deepEqual(sequence, [...sequence].sort((a, b) => a - b), "run events stay in sequence order");
});

test("a call that never recovers gets five retries, then the session fails with the provider's error", async () => {
  const run = await runScripted([failed(RATE_LIMIT)]);
  assert.equal(run.calls.length, 6, "the first attempt plus one request per retry");
  assert.ok(run.calls.every((turn) => turn.length === 1), "the turn is never sent again");
  // What the reviewer reports as "reviewer session failed: …", exactly as before this policy.
  assert.equal(run.error, RATE_LIMIT);
  assert.equal(run.text, undefined);
  assert.deepEqual(run.lines, [...ALL_RETRIES.map(retryLine), `reviewer session gave up after 5 retries: ${RATE_LIMIT}`]);
  assert.deepEqual(run.progress, run.lines.map((line) => ["info", line]));
});

test("a quota or billing limit is not retried, so the session still fails fast", async () => {
  for (const message of [PLAN_LIMIT, INSUFFICIENT_QUOTA]) {
    const run = await runScripted([failed(message)]);
    assert.equal(run.calls.length, 1, `one request: ${message}`);
    assert.equal(run.error, message);
    // Nothing was retried, so there is no retry line; the failure itself is reported as before.
    assert.deepEqual(run.lines, []);
    assert.deepEqual(run.progress, []);
  }
});

test("under the shipped policy a real session schedules its first retry 10 seconds out, of five", async () => {
  let session;
  let firstRetry;
  const run = await runScripted([failed(RATE_LIMIT)], {
    shortenWaits: false,
    onSession: (created) => { session = created; },
    observe: (event) => {
      if (event.type !== "auto_retry_start" || firstRetry) return;
      firstRetry = event;
      // That first wait is a real 10 s. abortRetry() ends it, but only once the wait has begun: the
      // SDK emits auto_retry_start before it creates the abort controller, so the call is deferred.
      setImmediate(() => session.abortRetry());
    },
  });
  assert.deepEqual(firstRetry, scheduled());
  assert.equal(run.calls.length, 1, "the wait was cut short, so the retry never ran");
  assert.ok(run.elapsedMs < 9_000, `the session must not sit out the wait it cancelled (${run.elapsedMs} ms)`);
  // A cancelled retry is reported as giving up, with the final error the SDK hands over.
  assert.deepEqual(run.lines, [
    `model request in reviewer session failed; retry 1 of 5 in 10s: ${RATE_LIMIT}`,
    "reviewer session gave up after 1 retry: Retry cancelled",
  ]);
});

test("compaction's summary call spends the same retry budget, and each of its retries is a line too", async () => {
  // A session this small never compacts on its own: the thresholds come down so the summary call runs.
  let session;
  const { sessions, calls } = offlineSessions([failed(RATE_LIMIT)], {
    extraSettings: { compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 } },
    onSession: (created) => { session = created; },
  });
  const run = await tappedSession(sessions, "run-compaction");
  try {
    for (const [role, text, timestamp] of [["user", "Please review the change.", 1], ["assistant", "Reading the diff first.", 2], ["user", "Go on.", 3]]) {
      session.sessionManager.appendMessage(role === "assistant" ? { ...answered(text), timestamp } : { role, content: text, timestamp });
    }
    session.refreshContext();
    // Manual here for want of a large context; a session that compacts itself makes the same summary call.
    await assert.rejects(session.compact(), /Summarization failed: 429/);
    assert.equal(calls.length, 6, "the summary call is retried five times, like any other model call");
    assert.deepEqual(run.lines, ALL_RETRIES.map(summaryLine));
    assert.deepEqual(run.progress(), [["info", "context compaction (manual) in reviewer session"], ...ALL_RETRIES.map((attempt) => ["info", summaryLine(attempt)])]);
  } finally {
    run.dispose();
  }
});

test("the real sessions of this file keep their temp directories out of the one the test files share", async () => {
  const { sessions } = offlineSessions([answered("done")]);
  const run = await tappedSession(sessions, "run-own-tmp");
  try {
    // A live session has exactly one directory, and it is in this file's own temp directory.
    assert.equal(sessionDirs().length, 1);
  } finally {
    run.dispose();
  }
  assert.deepEqual(sessionDirs(), []);
});

test("retry events reduce to one bounded line each, and nothing else is a retry line", () => {
  assert.equal(describeSessionRetry(scheduled(), "reviewer"), `model request in reviewer session failed; retry 1 of 5 in 10s: ${RATE_LIMIT}`);
  assert.equal(describeSessionRetry(scheduled({ attempt: 5, delayMs: 60_000 }), "verifier"), `model request in verifier session failed; retry 5 of 5 in 60s: ${RATE_LIMIT}`);
  assert.equal(describeSessionRetry(scheduled({ delayMs: 1500 }), "verifier"), `model request in verifier session failed; retry 1 of 5 in 1.5s: ${RATE_LIMIT}`);
  assert.equal(describeSessionRetry(scheduled({ delayMs: 250 }), "reviewer"), `model request in reviewer session failed; retry 1 of 5 in <1s: ${RATE_LIMIT}`);
  // A compaction summary's retry carries the same fields and is reported the same way.
  assert.equal(describeSessionRetry(scheduled({ type: "summarization_retry_scheduled" }), "reviewer"), `context summary in reviewer session failed; retry 1 of 5 in 10s: ${RATE_LIMIT}`);
  // A retry whose wait the SDK did not state is still reported.
  assert.equal(describeSessionRetry(scheduled({ delayMs: undefined }), "reviewer"), `model request in reviewer session failed; retry 1 of 5 in a moment: ${RATE_LIMIT}`);

  assert.equal(describeSessionRetry(gaveUp(), "reviewer"), `reviewer session gave up after 5 retries: ${RATE_LIMIT}`);
  assert.equal(describeSessionRetry(gaveUp({ attempt: 1 }), "verifier"), `verifier session gave up after 1 retry: ${RATE_LIMIT}`);
  assert.equal(describeSessionRetry(gaveUp({ attempt: 3 }), "reviewer"), `reviewer session gave up after 3 retries: ${RATE_LIMIT}`);
  assert.equal(describeSessionRetry(gaveUp({ finalError: undefined }), "reviewer"), "reviewer session gave up after 5 retries: unknown error");

  // No line for a recovery, for a malformed event, or for anything that is not a retry.
  for (const event of [
    undefined, null, "auto_retry_start", { type: "agent_end" }, { type: "compaction_start", reason: "threshold" },
    { type: "auto_retry_end", success: true, attempt: 2 }, { type: "auto_retry_end", success: false },
    { type: "auto_retry_start" },
    scheduled({ attempt: "1" }), scheduled({ maxAttempts: undefined }),
    { type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" },
    { type: "summarization_retry_finished" },
  ]) {
    assert.equal(describeSessionRetry(event, "reviewer"), undefined, JSON.stringify(event));
  }
});

test("a retry line quotes only a short, single-line reason, never the provider's whole payload", () => {
  const tail = "<provider internals that must not reach a progress line>".repeat(30);
  const payload = [
    "429 {\"error\":{\"message\":\"rate\n\tlimited\"},",
    "\u0000\"request_id\":\"req_0123456789abcdef\"}\u2028",
    tail,
  ].join("\r\n");
  const line = describeSessionRetry(scheduled({ attempt: 2, delayMs: 20_000, errorMessage: payload }), "reviewer");
  const reason = line.slice(line.indexOf(": ") + 2);
  const flat = '429 {"error":{"message":"rate limited"}, "request_id":"req_0123456789abcdef"} ' + tail;
  assert.ok(line.startsWith("model request in reviewer session failed; retry 2 of 5 in 20s: "));
  // Line breaks, control characters and line separators became one space each; the rest is cut at 120 code points.
  assert.equal(reason, [...flat].slice(0, 120).join("") + "…");
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(reason), "plain single-line text");
  assert.ok(!reason.includes(tail.slice(100)), "the tail of the payload is dropped");

  // A reason of nothing but whitespace is said to be unknown rather than shown blank.
  assert.ok(describeSessionRetry(scheduled({ errorMessage: " \n\t\u0000 " }), "reviewer").endsWith("unknown error"));
  // The cut never splits a surrogate pair.
  const astral = describeSessionRetry(scheduled({ errorMessage: "429 " + "😀".repeat(200) }), "reviewer");
  assert.ok(astral.endsWith("😀…") && !astral.includes("\ufffd"));
});

test("the sink hands a retry line to the caller even with nobody watching live, and only once", () => {
  // A local run: nothing listens on the bus, so the progress line is the only place a retry shows.
  assert.equal(hasRunEventListeners(), false);
  const lines = [];
  const quiet = createRunEventSink("run-quiet", "project-1", { onInfo: (line) => lines.push(line) });
  quiet.session({ sessionKind: "reviewer", role: "code reviewer" }).sdkEvent(scheduled());
  quiet.session({ sessionKind: "verifier", role: "finding verifier" }).sdkEvent(gaveUp());
  assert.deepEqual(lines, [
    `model request in reviewer session failed; retry 1 of 5 in 10s: ${RATE_LIMIT}`,
    `verifier session gave up after 5 retries: ${RATE_LIMIT}`,
  ]);

  // A sink built without the hook, which is how anything but the supervisor builds one, is unchanged:
  // the line is a run event and nothing else.
  const events = [];
  const unsubscribe = onRunEvent((event) => events.push(event));
  try {
    const reviewerSink = createRunEventSink("run-plain", "project-1");
    reviewerSink.runStarted({ mode: "change", base: null, head: "h", model: null });
    const reviewer = reviewerSink.session({ sessionKind: "reviewer", role: "code reviewer", round: 2 });
    reviewer.sdkEvent(scheduled({ attempt: 3, delayMs: 60_000 }));
    // Other session events still reach the bus exactly as before.
    reviewer.sdkEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });
    reviewer.sdkEvent({ type: "compaction_start", reason: "threshold" });
    reviewer.sdkEvent({ type: "auto_retry_end", success: true, attempt: 3 });
    assert.deepEqual(events.filter((event) => event.kind !== "run-start").map((event) => [event.kind, event.phase ?? event.deltaType, event.message ?? event.text]), [
      ["progress", "info", `model request in reviewer session failed; retry 3 of 5 in 60s: ${RATE_LIMIT}`],
      ["session-delta", "text", "hi"],
      ["progress", "info", "context compaction (threshold) in reviewer session"],
    ]);
    assert.deepEqual(events.map((event) => [event.kind, event.seq]), [["run-start", 1], ["progress", 2], ["session-delta", 3], ["progress", 4]], "one sequence number per emitted event, the start first");
    assert.equal(events[1].round, undefined, "a session-derived line carries no round of its own");
  } finally {
    unsubscribe();
  }
});

test("a caller's progress channel that throws cannot fail the review, and the live bus still gets the line", () => {
  const events = [];
  const unsubscribe = onRunEvent((event) => events.push(event));
  try {
    const throwingSink = createRunEventSink("run-throwing", "project-1", { onInfo: () => { throw new Error("progress channel is gone"); } });
    throwingSink.runStarted({ mode: "change", base: null, head: "h", model: null });
    const session = throwingSink
      .session({ sessionKind: "reviewer", role: "code reviewer" });
    assert.doesNotThrow(() => session.sdkEvent(scheduled()));
    assert.deepEqual(events.map((event) => [event.kind, event.message]), [["run-start", undefined], ["progress", `model request in reviewer session failed; retry 1 of 5 in 10s: ${RATE_LIMIT}`]]);
  } finally {
    unsubscribe();
  }
});
