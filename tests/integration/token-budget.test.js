import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { auditIssues, findIssues } from "../../dist/core/supervisor.js";
import { createAppContext } from "../../dist/app/context.js";
import { findExitCode } from "../../dist/app/output.js";
import { createTempGitRepo, submitVerdictWithEvidence } from "../fixtures/helpers.js";

/**
 * Token ceilings are opt-in (ADR 0006, amended 2026-12-07), driven by scripted
 * sessions with injected usage — no model, no network. `find` has no default
 * token ceiling: a scripted session reports whatever usage a scenario needs,
 * so a reviewer or verifier spend far above the removed 1.2M/0.8M defaults
 * costs nothing and proves that only an explicit `--max-tokens N` stops a run.
 */

/** The role ceilings ADR 0006 gave `find` until the 2026-12-07 amendment; every "no ceiling" scenario spends past them. */
const REMOVED_REVIEWER_DEFAULT = 1_200_000;
const REMOVED_VERIFIER_DEFAULT = 800_000;

const CANDIDATE = {
  title: "retry quota consumed without remote attempt",
  claim: "retry quota is consumed without an actual remote gateway attempt",
  trigger: "gateway exception before charge",
  category: "correctness",
  severity: "P1",
  entityKey: "PaymentService.retry",
  featureKey: "payment-retry",
};

/** Role-addressed injected usage: every bucket explicit, input in the prompt-side unit the removed ceilings were measured on. */
function roleUsage(inputTokens) {
  return {
    inputTokens, outputTokens: 25_000, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: inputTokens + 25_000, cost: 0.1, durationMs: 5, toolCalls: 3, repeatedToolCalls: 0,
  };
}

/**
 * Scripted factory with per-role usage injection and session accounting. The
 * reviewer/verifier scripts invoke the very tools the real sessions expose.
 */
function scriptedFactory({ reviewer, verifier, usage = {} }) {
  const factory = {
    reviewerSessions: 0,
    verifierSessions: 0,
    async createSession(config) {
      const role = config.systemRole === "code reviewer" ? "reviewer" : "verifier";
      factory[role === "reviewer" ? "reviewerSessions" : "verifierSessions"] += 1;
      const injected = usage[role];
      return {
        config,
        async prompt(text) {
          const tool = (name) => {
            const found = config.tools.find((entry) => entry.name === name);
            if (!found) throw new Error(`tool not found in fake session: ${name}`);
            return found;
          };
          if (role === "reviewer") await reviewer(tool, text, config);
          else await verifier(tool, text, config);
        },
        getLastAssistantText: () => "fake assistant text",
        getLastAssistantError: () => undefined,
        ...(injected ? { getUsage: () => ({ ...injected }) } : {}),
        dispose() {},
      };
    },
  };
  return factory;
}

function setupRepo() {
  const repo = createTempGitRepo();
  repo.write("src/pay.ts", "export function retry(): void {}\n");
  repo.commit("init");
  repo.write("src/pay.ts", "export function retry(): void { consumeQuota(); }\n");
  repo.commit("introduce bug");
  return repo;
}

/** Record \`count\` distinct candidates, then hand the round back. */
async function recordCandidates(tool, count, needsMoreRounds, tag = "") {
  for (let i = 1; i <= count; i++) {
    await tool("record_candidate").execute({
      title: `${CANDIDATE.title}${tag} ${i}`,
      claim: `${CANDIDATE.claim}${tag} (${i})`,
      trigger: `${CANDIDATE.trigger}${tag} ${i}`,
      category: CANDIDATE.category,
      severity: CANDIDATE.severity,
      featureKey: CANDIDATE.featureKey,
      entityKey: `${CANDIDATE.entityKey}.${i}`,
      anchors: [{ path: "src/pay.ts", startLine: 1 }],
      evidence: [{ kind: "code", path: "src/pay.ts", startLine: 1, excerpt: "consumeQuota()" }],
    });
  }
  await tool("finish_round").execute({
    summary: `recorded ${count} candidate(s), wants another pass`,
    nextFocus: ["PaymentGateway.charge"],
    needsMoreRounds,
  });
}

const confirm = async (tool) => {
  await submitVerdictWithEvidence(tool, { verdict: "confirmed", rationale: "traced the path: consumeQuota runs before the gateway call", confidence: 0.9 });
};

async function withRepo(fn) {
  const repo = setupRepo();
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
  try {
    return await fn(repo, ctx);
  } finally {
    ctx.memory.close();
    repo.cleanup();
  }
}

/**
 * A reviewer that reads the changed hunk every round (an unread diff would
 * schedule the forced coverage round and confound "one more round" with "the
 * coverage follow-up"), records `firstRound` candidates in round 1 and asks
 * for exactly `rounds` rounds in total.
 */
function reviewingReviewer(rounds, firstRound) {
  let seen = 0;
  return async (tool) => {
    seen += 1;
    await tool("get_change").execute({ path: "src/pay.ts", hunkIndex: 0 });
    await recordCandidates(tool, seen === 1 ? firstRound : 0, seen < rounds, ` r${seen}`);
  };
}

test("findIssues: no ceiling by default — a reviewer spend above the removed 1.2M default keeps reviewing and the run ends on reviewer completion", async () => {
  const savedTranscripts = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  try {
    await withRepo(async (repo, ctx) => {
      const factory = scriptedFactory({
        usage: {
          reviewer: roleUsage(REMOVED_REVIEWER_DEFAULT + 50_000),
          verifier: roleUsage(10_000),
        },
        reviewer: reviewingReviewer(2, 2),
        verifier: confirm,
      });
      const outcome = await findIssues({
        repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
        options: { maxRounds: 3 },
      });

      // The round-1 spend is what used to end the run; it now buys round 2,
      // which the reviewer asked for and maxRounds allows.
      assert.equal(factory.reviewerSessions, 2);
      assert.equal(factory.verifierSessions, 2);
      assert.equal(outcome.pendingCandidates, 0);
      assert.equal(outcome.findings.length, 2);
      assert.ok(outcome.findings.every((row) => row.status === "confirmed"));
      assert.ok(outcome.usage.inputTokens >= REMOVED_REVIEWER_DEFAULT * 2, "both heavy reviewer sessions were charged");

      // No ceiling was hit, so nothing is reported as a budget stop and the
      // run is a complete one.
      assert.equal(outcome.stoppedBecause, "reviewer signaled completion");
      assert.equal(outcome.budgetStop, null);
      assert.equal(outcome.incomplete, false);

      // The exit-code contract is untouched: 0 without --fail-on, 1 on a
      // reported P1, and never 3 — the run is complete.
      assert.equal(findExitCode(outcome.findings, "none", outcome.incomplete), 0);
      assert.equal(findExitCode(outcome.findings, "P1", outcome.incomplete), 1);
      assert.equal(findExitCode([], "P1", outcome.incomplete), 0);

      // The persisted run record and the run manifest agree.
      const run = ctx.memory.findings.runById(outcome.runId);
      assert.equal(run.status, "completed");
      assert.doesNotMatch(run.notes, /token budget exhausted/);
      const manifest = JSON.parse(readFileSync(path.join(outcome.transcriptDir, "run.json"), "utf8"));
      assert.equal(manifest.status, "completed");
      assert.equal(manifest.incomplete, false);
      assert.equal(manifest.stoppedBecause, "reviewer signaled completion");
      assert.equal(manifest.budgetStop, null);
      assert.ok(manifest.usage.inputTokens >= REMOVED_REVIEWER_DEFAULT * 2);
    });
  } finally {
    if (savedTranscripts === undefined) delete process.env.PIR_TRANSCRIPTS;
    else process.env.PIR_TRANSCRIPTS = savedTranscripts;
  }
});

test("findIssues: no ceiling by default — a verifier spend above the removed 0.8M default neither stops the run nor leaves the backlog unverified", async () => {
  await withRepo(async (repo, ctx) => {
    const factory = scriptedFactory({
      usage: {
        reviewer: roleUsage(50_000),
        verifier: roleUsage(REMOVED_VERIFIER_DEFAULT + 100_000),
      },
      reviewer: reviewingReviewer(2, 3),
      verifier: confirm,
    });
    const outcome = await findIssues({
      repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
      options: { maxRounds: 3 },
    });

    // Every verdict already crosses the removed verifier ceiling; all three
    // candidates are still verified and the reviewer still gets round 2.
    assert.equal(factory.verifierSessions, 3);
    assert.equal(outcome.pendingCandidates, 0);
    assert.equal(outcome.findings.length, 3);
    assert.equal(factory.reviewerSessions, 2);
    assert.ok(outcome.usage.inputTokens >= (REMOVED_VERIFIER_DEFAULT + 100_000) * 3);
    assert.equal(outcome.stoppedBecause, "reviewer signaled completion");
    assert.equal(outcome.budgetStop, null);
    assert.equal(outcome.incomplete, false);
  });
});

test("findIssues: --max-tokens unlimited is equivalent to omitting the flag (no ceiling by default)", async () => {
  const shapes = [
    ["an absent flag", undefined],
    ["the unlimited opt-out", null],
    ["an explicit ceiling the spend never reaches", 10_000_000],
  ];
  for (const [label, maxTokens] of shapes) {
    await withRepo(async (repo, ctx) => {
      const factory = scriptedFactory({
        usage: {
          reviewer: roleUsage(REMOVED_REVIEWER_DEFAULT + 50_000),
          verifier: roleUsage(10_000),
        },
        reviewer: reviewingReviewer(2, 1),
        verifier: confirm,
      });
      const outcome = await findIssues({
        repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
        options: { maxRounds: 3, ...(maxTokens === undefined ? {} : { maxTokens }) },
      });

      assert.equal(factory.reviewerSessions, 2, `${label}: no default ceiling may apply`);
      assert.equal(factory.verifierSessions, 1, `${label}: the round-1 candidate is verified`);
      assert.equal(outcome.pendingCandidates, 0, `${label}`);
      assert.equal(outcome.stoppedBecause, "reviewer signaled completion", `${label}`);
      assert.equal(outcome.budgetStop, null, `${label}`);
      assert.equal(outcome.incomplete, false, `${label}`);
    });
  }
});

test("findIssues: an explicit --max-tokens N below the spend still stops the run hard — the pending backlog stays unverified", async () => {
  const savedTranscripts = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  try {
    await withRepo(async (repo, ctx) => {
      const factory = scriptedFactory({
        usage: {
          reviewer: roleUsage(REMOVED_REVIEWER_DEFAULT + 50_000),
          verifier: roleUsage(10_000),
        },
        reviewer: reviewingReviewer(2, 2),
        verifier: confirm,
      });
      const outcome = await findIssues({
        repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
        options: { maxRounds: 3, maxTokens: 1_000_000 },
      });

      // (a) The round-1 reviewer session alone crosses the explicit ceiling,
      // so the drain admits nothing and the loop starts no new round.
      assert.equal(factory.reviewerSessions, 1);
      assert.equal(factory.verifierSessions, 0);
      assert.equal(outcome.pendingCandidates, 2);
      assert.equal(outcome.findings.length, 0);

      // The stop names the explicit ceiling on measured total tokens — not a
      // role ceiling, not a generic round limit.
      assert.equal(outcome.stoppedBecause, `token budget exhausted (${REMOVED_REVIEWER_DEFAULT + 50_000 + 25_000} tokens)`);
      assert.deepEqual(outcome.budgetStop, { kind: "tokens", reason: outcome.stoppedBecause });

      // Un-reviewed, un-verified work still reports incomplete and the
      // exit-code contract is untouched (0 without --fail-on, 3 for
      // incomplete work under a gate).
      assert.equal(outcome.incomplete, true);
      assert.equal(findExitCode(outcome.findings, "none", outcome.incomplete), 0);
      assert.equal(findExitCode(outcome.findings, "P1", outcome.incomplete), 3);

      // (b) The persisted run record and the run manifest both record the stop.
      const run = ctx.memory.findings.runById(outcome.runId);
      assert.equal(run.status, "incomplete");
      assert.match(run.notes, /token budget exhausted/);
      const manifest = JSON.parse(readFileSync(path.join(outcome.transcriptDir, "run.json"), "utf8"));
      assert.equal(manifest.status, "incomplete");
      assert.equal(manifest.incomplete, true);
      assert.equal(manifest.stoppedBecause, outcome.stoppedBecause);
      assert.deepEqual(manifest.budgetStop, { kind: "tokens", reason: outcome.stoppedBecause });
    });
  } finally {
    if (savedTranscripts === undefined) delete process.env.PIR_TRANSCRIPTS;
    else process.env.PIR_TRANSCRIPTS = savedTranscripts;
  }
});

test("findIssues: an explicit wall-clock ceiling still stops the run hard — budgetStop names the wall clock", async () => {
  await withRepo(async (repo, ctx) => {
    // The clock is moved by hand so the ceiling expires mid-discovery on every
    // machine: a real 1ms ceiling is already spent on the setup before round 1
    // (the run then stops before any session), and a larger real one races the
    // runner's load.
    const realNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;
    try {
      const factory = scriptedFactory({
        usage: { reviewer: roleUsage(50_000), verifier: roleUsage(10_000) },
        reviewer: async (tool) => {
          await recordCandidates(tool, 2, true);
          offsetMs = 120_000; // the 60s ceiling runs out after discovery, before any admission
        },
        verifier: confirm,
      });
      const outcome = await findIssues({
        repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
        options: { maxRounds: 3, maxWallClockMs: 60_000 },
      });

      // The wall clock is a hard ceiling exactly like --max-tokens: the drain
      // admits nothing, the loop starts no new round, and the stop is reported.
      assert.equal(factory.reviewerSessions, 1);
      assert.equal(factory.verifierSessions, 0);
      assert.equal(outcome.pendingCandidates, 2);
      assert.match(outcome.stoppedBecause, /^wall-clock budget exhausted \((\d+)s\)$/);
      assert.ok(Number(/\((\d+)s\)$/.exec(outcome.stoppedBecause)[1]) >= 120, "the reason carries the elapsed time");
      assert.deepEqual(outcome.budgetStop, { kind: "wall-clock", reason: outcome.stoppedBecause });
      assert.equal(outcome.incomplete, true);
      assert.equal(findExitCode(outcome.findings, "none", outcome.incomplete), 0);
      assert.equal(findExitCode(outcome.findings, "P1", outcome.incomplete), 3);
    } finally {
      Date.now = realNow;
    }
  });
});

test("findIssues: with no ceiling nothing defers a stop — a backlog that outlives maxRounds stays pending and the reason is the round limit", async () => {
  await withRepo(async (repo, ctx) => {
    const factory = scriptedFactory({
      usage: {
        reviewer: roleUsage(REMOVED_REVIEWER_DEFAULT + 50_000),
        verifier: roleUsage(10_000),
      },
      reviewer: async (tool) => { await recordCandidates(tool, 5, true); },
      verifier: confirm,
    });
    const outcome = await findIssues({
      repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory,
      options: { maxRounds: 2, maxVerificationsPerRound: 2 },
    });

    // The spend above the removed default stops nothing, so the round limit is
    // what binds: two drains of two leave one candidate pending. No budget
    // stop defers past maxRounds any more — that deferral was the grace of the
    // removed role ceilings (dogfood F-178) and left with them.
    assert.equal(factory.reviewerSessions, 1, "drain-only rounds run no reviewer");
    assert.equal(factory.verifierSessions, 4);
    assert.equal(outcome.findings.length, 4);
    assert.equal(outcome.pendingCandidates, 1);
    assert.equal(outcome.pendingFindings.length, 1);
    assert.equal(outcome.rounds.length, 2, "the loop stops at maxRounds");
    assert.equal(outcome.stoppedBecause, "max rounds reached (2)");
    assert.equal(outcome.budgetStop, null, "the round limit is not a budget ceiling");
    assert.equal(outcome.incomplete, true);
  });
});

test("auditIssues: audit keeps the pre-budget semantics — no default token ceiling", async () => {
  const repo = createTempGitRepo("pir-audit-b3-");
  repo.write("src/a/util.ts", "export const id = (x) => x;\n");
  repo.write("src/b/calc.ts", "export const add = (a, b) => a + b;\n");
  repo.commit("code");
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "memory.sqlite") });
  // Same shape as the find scenarios: a reviewer session far above the
  // removed 1.2M find default must not stop or truncate an audit.
  const factory = scriptedFactory({
    usage: { reviewer: roleUsage(REMOVED_REVIEWER_DEFAULT * 2 + 1), verifier: roleUsage(10_000) },
    reviewer: async (tool, prompt) => {
      const owned = [...prompt.matchAll(/^- (\S+) \((?:from line \d+ to end|lines \d+-\d+)\)$/gm)].map((match) => match[1]);
      for (const file of owned) await tool("read_code").execute({ path: file });
      await tool("finish_round").execute({ summary: `covered ${owned.join(", ")}`, nextFocus: [], needsMoreRounds: false });
    },
    verifier: confirm,
  });
  try {
    const outcome = await auditIssues({ repoRoot: repo.dir, memory: ctx.memory, codeMap: ctx.codeMap, factory });
    assert.equal(factory.reviewerSessions, 2, "every planned unit still runs");
    assert.equal(outcome.stoppedBecause, "audit discovery complete");
    assert.equal(outcome.budgetStop, null);
    assert.equal(outcome.incomplete, false);
    assert.equal(outcome.coverage.filesReviewed, 2);
  } finally {
    ctx.memory.close();
    repo.cleanup();
  }
});
