import { test } from "node:test";
import assert from "node:assert/strict";
import { Budget, inputTokensOf } from "../../dist/core/budget.js";

const usage = (over = {}) => ({
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
  cost: 0, durationMs: 1, toolCalls: 0, repeatedToolCalls: 0, ...over,
});

test("Opt-in ceilings: budget.ts exports no role ceilings and Budget has no graceful stop", async () => {
  // ADR 0006's default 1.2M reviewer + 0.8M verifier input-token ceilings were
  // removed on 2026-12-07 (amendment): they truncated a thorough review of a
  // medium or large change before the diff had been read. Pinned on purpose —
  // a default ceiling may only come back as another recorded ADR 0006
  // amendment, not by an incidental edit.
  const module = await import("../../dist/core/budget.js");
  assert.equal("DEFAULT_FIND_REVIEWER_INPUT_TOKENS" in module, false);
  assert.equal("DEFAULT_FIND_VERIFIER_INPUT_TOKENS" in module, false);
  assert.equal("gracefulExhausted" in Budget.prototype, false, "the grace left with the ceilings it applied to");
});

test("Opt-in ceilings: prompt-side spend sums uncached input + cache reads + cache writes, attributed per role", () => {
  assert.equal(inputTokensOf(usage({ inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30 })), 60);
  assert.equal(inputTokensOf(usage({ inputTokens: 5 })), 5, "partial usage must not poison the sum with NaN");

  const budget = new Budget({ maxRounds: 2 });
  budget.chargeSession(usage({ inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30, outputTokens: 500, totalTokens: 560 }), "reviewer");
  assert.equal(budget.reviewerInputTokens, 60);
  assert.equal(budget.inputTokenEstimate, 60);
  assert.equal(budget.verifierInputTokens, 0);
  assert.equal(budget.tokenEstimate, 560, "the whole-run counter keeps the measured-total semantics");
});

test("Opt-in ceilings: a budget with no ceilings is unlimited — spend alone never exhausts it (find's and audit's shape)", () => {
  const budget = new Budget({ maxRounds: 2 });
  // Each role spends far past its removed default (1.2M reviewer, 0.8M verifier).
  budget.chargeSession(usage({ inputTokens: 2_500_000, outputTokens: 50_000, totalTokens: 2_550_000 }), "reviewer");
  budget.chargeSession(usage({ inputTokens: 50_000_000, totalTokens: 50_000_000 }), "verifier");
  assert.equal(budget.reviewerInputTokens, 2_500_000, "role attribution is still tracked for accounting");
  assert.equal(budget.verifierInputTokens, 50_000_000);
  assert.equal(budget.inputTokenEstimate, 52_500_000);
  assert.equal(budget.ceilingHit(), null);
  assert.equal(budget.exhausted(), null);
  assert.equal(budget.hardExhausted(), null, "the drain's admission gate stays open");
});

test("Opt-in ceilings: an explicit maxTokens ceiling stays hard and keeps the measured-total accounting", () => {
  const under = new Budget({ maxRounds: 3, maxTokens: 100 });
  under.chargeSession(usage({ inputTokens: 80, outputTokens: 19, totalTokens: 99 }), "reviewer");
  assert.equal(under.exhausted(), null, "one token below the ceiling is not a hit");

  const budget = new Budget({ maxRounds: 3, maxTokens: 100 });
  budget.chargeSession(usage({ inputTokens: 90, outputTokens: 20, totalTokens: 110 }), "verifier");

  assert.equal(budget.verifierInputTokens, 90, "role attribution is still tracked under an explicit ceiling");
  const hit = budget.ceilingHit();
  assert.equal(hit.kind, "tokens");
  assert.equal(hit.reason, "token budget exhausted (110 tokens)");
  assert.equal(budget.exhausted(), hit.reason);
  assert.equal(budget.hardExhausted(), hit.reason, "an explicit ceiling still refuses new verifier admissions");
});

test("Opt-in ceilings: role-less charges count toward the whole-run totals only", () => {
  const budget = new Budget({ maxRounds: 2, maxTokens: 100 });
  budget.chargeSession(usage({ inputTokens: 200, totalTokens: 200 }));
  assert.equal(budget.reviewerInputTokens, 0);
  assert.equal(budget.verifierInputTokens, 0);
  assert.equal(budget.inputTokenEstimate, 200);
  assert.equal(budget.ceilingHit().kind, "tokens", "the whole-run ceiling sees it even though no role does");
});

test("Opt-in ceilings: estimated fallback spend is attributed to the charging role and marks usage incomplete", () => {
  const budget = new Budget({ maxRounds: 2 });
  budget.chargeSession(undefined, "reviewer", "x".repeat(400)); // 4 chars/token -> 100 estimated tokens
  assert.equal(budget.reviewerInputTokens, 100);
  assert.equal(budget.tokenEstimate, 100);
  assert.equal(budget.usage, undefined);
  assert.equal(budget.usageComplete, false);
  assert.equal(budget.ceilingHit(), null, "no ceiling is configured, so the estimate is accounting only");

  // Under an explicit ceiling the same estimate counts, reported as approximate.
  const capped = new Budget({ maxRounds: 2, maxTokens: 100 });
  capped.chargeSession(undefined, "verifier", "x".repeat(400));
  assert.equal(capped.verifierInputTokens, 100);
  assert.equal(capped.usageComplete, false);
  assert.equal(capped.hardExhausted(), "token budget exhausted (~100 tokens)");
});

test("Opt-in ceilings: the wall clock stays a hard ceiling", async () => {
  const budget = new Budget({ maxRounds: 3, maxWallClockMs: 1 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(budget.ceilingHit().kind, "wall-clock");
  assert.equal(budget.exhausted(), budget.ceilingHit().reason);
  assert.match(budget.hardExhausted(), /wall-clock budget exhausted/);
});
