import { test } from "node:test";
import assert from "node:assert/strict";
import { appendRunUsage, splitModelSpec, toHostUsageRecord } from "../../dist/extension/usage.js";
import { addSessionUsage } from "../../dist/core/budget.js";

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, totalTokens: 160, cost: 0.01, durationMs: 5, toolCalls: 2, repeatedToolCalls: 1 };

test("splitModelSpec turns specs into label pairs and degrades gracefully", () => {
  assert.deepEqual(splitModelSpec("zai-coding-cn/glm-5.3"), { provider: "zai-coding-cn", model: "glm-5.3" });
  assert.deepEqual(splitModelSpec("glm-5.3"), { provider: "pi", model: "glm-5.3" });
  assert.deepEqual(splitModelSpec(undefined), { provider: "pi", model: "default" });
  assert.deepEqual(splitModelSpec("/glm"), { provider: "pi", model: "/glm" }, "no provider part is a bare id");
  assert.deepEqual(splitModelSpec("zai/"), { provider: "pi", model: "zai/" }, "no model part is a bare id");
});

test("toHostUsageRecord maps buckets, keeps one cost total, and omits an absent note", () => {
  const record = toHostUsageRecord(usage, "zai-coding-cn/glm-5.3", "pir-review");
  assert.deepEqual(record, {
    kind: "pir-review",
    provider: "zai-coding-cn",
    model: "glm-5.3",
    usage: {
      input: 100, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: 160,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    },
  });
  assert.equal(toHostUsageRecord(usage, "zai-coding-cn/glm-5.3", "pir-review", "note text").note, "note text");
});

test("appendRunUsage is best-effort: absent usage, old hosts, and throwing hosts all stay silent", () => {
  const calls = [];
  const spyHost = { appendUsage: (record) => { calls.push(record); } };
  const throwingHost = { appendUsage: () => { throw new Error("host bug"); } };

  assert.equal(appendRunUsage(spyHost, undefined, { kind: "pir-review" }), false);
  assert.equal(calls.length, 0, "no measured usage means no record");

  assert.equal(appendRunUsage({}, usage, { kind: "pir-review", modelSpec: "zai/glm-5.3" }), false, "pi < 1.8.0 has no appendUsage");
  assert.equal(appendRunUsage(throwingHost, usage, { kind: "pir-review", modelSpec: "zai/glm-5.3" }), false, "a host bug must not fail the review");
  assert.equal(calls.length, 0);

  assert.equal(appendRunUsage(spyHost, usage, { kind: "pir-review", modelSpec: "zai/glm-5.3" }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "zai");
  assert.equal(calls[0].usage.totalTokens, 160);
  assert.equal(calls[0].usage.cost.total, 0.01);
});

test("addSessionUsage sums every field and owns the returned object", () => {
  const sum = addSessionUsage(usage, usage);
  assert.deepEqual(sum, { inputTokens: 200, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 20, totalTokens: 320, cost: 0.02, durationMs: 10, toolCalls: 4, repeatedToolCalls: 2 });
  assert.equal(usage.totalTokens, 160, "inputs are not mutated");
});
