import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
// pi-ai is pi-coding-agent's own dependency, not one of pir's: no production code imports it.
// These tests do, for the retry classifier and the backoff the SDK session calls. Nothing here
// creates a ModelRuntime, reads auth, or opens a connection: the runtime below is a closed fake.
import { isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai";
import { createIsolatedSessionOptions, createReviewSettings } from "../../dist/agents/session-factory.js";

/**
 * ADR 0028: every pir session retries a model call that fails with a transient provider error.
 * The policy is proved here without a model: through the settings the session receives, the
 * schedule through the SDK's own backoff and the classification through its own classifier.
 */

const model = {
  id: "test-model", name: "Offline test model", provider: "offline-test",
  api: "openai-completions", baseUrl: "https://invalid.invalid", reasoning: true,
  input: ["text"], contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const runtime = new Proxy({
  getModels: () => [model],
  hasConfiguredAuth: () => true,
}, {
  get(target, key) {
    if (key === "then") return undefined;
    if (key in target) return target[key];
    throw new Error(`Unexpected model/auth access in offline test: ${String(key)}`);
  },
});

/** The error that failed a reviewer started beside eight concurrent sessions (Z.ai code 1302). */
const RATE_LIMIT = '429 {"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}';
/**
 * Z.ai's plan usage limit, sent as HTTP 429 like a rate limit (SDK changelog 1.5.0, #11537). The
 * message text here is a stand-in: the SDK keys on the code, and the limit resets after hours.
 */
const PLAN_LIMIT = '429 {"code":"1308","message":"usage limit of the plan reached"}';
const INSUFFICIENT_QUOTA = "429 You exceeded your current quota, please check your plan and billing details. (insufficient_quota)";

const POLICY = { enabled: true, maxRetries: 5, baseDelayMs: 10_000, maxAgentDelayMs: 60_000 };

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const failed = (errorMessage) => ({
  role: "assistant", provider: model.provider, model: model.id, api: model.api,
  stopReason: "error", errorMessage, content: [], usage, timestamp: 0,
});
const answered = (text) => ({
  role: "assistant", provider: model.provider, model: model.id, api: model.api,
  stopReason: "stop", content: [{ type: "text", text }], usage, timestamp: 0,
});

test("review settings carry the bounded retry policy and leave provider-level retries alone", () => {
  assert.deepEqual(createReviewSettings().getRetrySettings(), POLICY);
  // The session receives exactly that manager, and every session pir builds does the same.
  const { settingsManager } = createIsolatedSessionOptions(
    { cwd: "/not-read/project", systemRole: "code reviewer", builtinTools: ["read"], tools: [] },
    { agentDir: "/not-read/global", modelRuntime: runtime, model, thinkingLevel: "off" },
  );
  assert.deepEqual(settingsManager.getRetrySettings(), POLICY);
  // pir sets no retries inside the provider adapters: the session budget above is the only retry layer it configures.
  assert.deepEqual(settingsManager.getProviderRetrySettings(), { timeoutMs: undefined, maxRetries: undefined, maxRetryDelayMs: 60_000 });
  // Settings are per session: one session's toggle never reaches another's.
  const toggled = createReviewSettings();
  toggled.setRetryEnabled(false);
  assert.equal(toggled.getRetrySettings().enabled, false);
  assert.deepEqual(createReviewSettings().getRetrySettings(), POLICY);
});

test("the policy waits 10, 20, 40, 60, 60 seconds: 190 seconds at most per call that never recovers", () => {
  const policy = createReviewSettings().getRetrySettings();
  const waits = Array.from({ length: policy.maxRetries }, (_, index) => retryDelayMs(policy, index + 1));
  assert.deepEqual(waits, [10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.equal(waits.reduce((sum, wait) => sum + wait, 0), 190_000);
  assert.equal(waits.length + 1, 6, "the first attempt plus one request per retry");
  // What this replaces. The SDK default is 14 seconds in total, which an account-level limit shared
  // with concurrent sessions does not clear inside: a review died 38 seconds after process start on it.
  const defaults = SettingsManager.inMemory({}, { projectTrusted: false }).getRetrySettings();
  assert.deepEqual(defaults, { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60_000 });
  assert.deepEqual([1, 2, 3].map((attempt) => retryDelayMs(defaults, attempt)), [2_000, 4_000, 8_000]);
});

test("the SDK's classifier retries the 1302 account rate limit and fails fast on quota and billing limits", () => {
  // The classifier is imported by bare specifier. That is the SDK session's own copy only while
  // pi-ai is installed beside pi-coding-agent rather than nested underneath it.
  const sdkDir = path.resolve(path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "..");
  assert.equal(existsSync(path.join(sdkDir, "node_modules", "@earendil-works", "pi-ai")), false, "pi-ai is nested under pi-coding-agent");

  for (const message of [
    RATE_LIMIT,
    "429 Too Many Requests",
    "503 Service Unavailable",
    '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    "fetch failed",
  ]) {
    assert.equal(isRetryableAssistantError(failed(message)), true, `retryable: ${message}`);
  }
  // Each of these arrives as a 429 or reads like a limit, and waiting cannot clear any of them.
  for (const message of [PLAN_LIMIT, INSUFFICIENT_QUOTA, "429 quota exceeded", "401 Incorrect API key provided"]) {
    assert.equal(isRetryableAssistantError(failed(message)), false, `not retried: ${message}`);
  }
  // Only a failed response is classified at all.
  assert.equal(isRetryableAssistantError(answered(RATE_LIMIT)), false);
  assert.equal(isRetryableAssistantError(failed(undefined)), false);
});
