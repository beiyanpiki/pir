import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTempGitRepo, readWholeDiff } from "../fixtures/helpers.js";
import { registerReviewCommands } from "../../dist/extension/commands.js";

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, totalTokens: 160, cost: 0.01, durationMs: 5, toolCalls: 2, repeatedToolCalls: 1 };

/**
 * Load the compiled extension factory with a mock ExtensionAPI — the same
 * interface pi provides — and verify command registration and end-to-end
 * handler wiring without a running pi instance.
 */
async function loadExtension() {
  const extension = await import("../../dist/extension/index.js");
  const commands = new Map();
  const events = [];
  const pi = {
    registerCommand: (name, options) => commands.set(name, options),
    on: (event, handler) => {
      events.push(event);
      return () => {};
    },
  };
  extension.default(pi);
  return { commands, events };
}

function makeCtx(repoDir) {
  const notifications = [];
  return {
    notifications,
    cwd: repoDir,
    ui: {
      notify: (message, type) => notifications.push({ message, type }),
      setStatus: () => {},
    },
  };
}

test("extension factory registers the five /review-* commands", async () => {
  const { commands, events } = await loadExtension();
  assert.deepEqual(
    [...commands.keys()].sort(),
    ["review-audit", "review-feedback", "review-find", "review-memory", "review-remember"],
  );
  assert.ok(commands.get("review-feedback").description.length > 0);
  assert.ok(events.includes("session_shutdown"));
});

test("/review-memory status renders project state through the shared app layer", async () => {
  const repo = createTempGitRepo("pir-ext-");
  try {
    const { commands } = await loadExtension();
    const ctx = makeCtx(repo.dir);
    await commands.get("review-memory").handler("status", ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0].message, /project /);
    assert.match(ctx.notifications[0].message, /codegraph/);
  } finally {
    repo.cleanup();
  }
});

test("/review-remember + /review-feedback handlers round-trip into memory", async (t) => {
  const repo = createTempGitRepo("pir-ext2-");
  const dbPath = path.join(repo.dir, "m.sqlite");
  process.env.PIR_MEMORY_DB = dbPath;
  t.after(() => delete process.env.PIR_MEMORY_DB);
  try {
    const { commands } = await loadExtension();

    const rememberCtx = makeCtx(repo.dir);
    await commands
      .get("review-remember")
      .handler('project invariant "All financial writes must be idempotent"', rememberCtx);
    assert.match(rememberCtx.notifications[0].message, /remembered \(project\)/);

    const { Memory } = await import("../../dist/memory/index.js");
    const { buildIdentity } = await import("../../dist/findings/identity.js");
    const memory = await Memory.open(repo.dir, { dbPath: path.join(repo.dir, "m.sqlite") });
    const identity = buildIdentity({
      featureKey: null,
      entityKey: "PaymentService.retry",
      category: "correctness",
      claim: "quota claim",
      trigger: "gateway throws",
    });
    const row = memory.findings.insert(
      {
        title: "t",
        claim: "quota claim",
        trigger: "gateway throws",
        category: "correctness",
        severity: "P1",
        entityKey: "PaymentService.retry",
        anchors: [],
        evidence: [],
        round: 1,
        identity,
        status: "confirmed",
        memoryMatches: [],
      },
      "run-1",
    );
    memory.close();

    const feedbackCtx = makeCtx(repo.dir);
    await commands
      .get("review-feedback")
      .handler(`F-1 expected "retry_count intentionally counts attempts"`, feedbackCtx);
    assert.match(feedbackCtx.notifications[0].message, /confirmed -> expected/);
    assert.match(feedbackCtx.notifications[0].message, /issue memory recorded/);
  } finally {
    repo.cleanup();
  }
});

test("/review-feedback usage errors notify instead of throwing", async () => {
  const repo = createTempGitRepo("pir-ext3-");
  try {
    const { commands } = await loadExtension();
    const ctx = makeCtx(repo.dir);
    await commands.get("review-feedback").handler("", ctx);
    assert.match(ctx.notifications[0].message, /usage:/);
    assert.equal(ctx.notifications[0].type, "warning");
  } finally {
    repo.cleanup();
  }
});

test("Default budget: --max-tokens uses the shared unlimited-aware contract on both review lanes", async () => {
  const { extractMaxTokens } = await import("../../dist/extension/commands.js");
  assert.equal(extractMaxTokens([]), undefined);
  assert.equal(extractMaxTokens(["--max-tokens", "250000"]), 250000);
  assert.equal(extractMaxTokens(["--max-tokens", "unlimited"]), null, "the documented opt-out parses to null, never NaN");
  assert.equal(extractMaxTokens(["--max-tokens", " UNLIMITED "]), null);

  const repo = createTempGitRepo("pir-ext-maxtok-");
  try {
    const { commands } = await loadExtension();
    // Both handlers parse before any session runs, so the dedicated parser's
    // own message proves the flag is wired on each lane: /review-find
    // previously ignored --max-tokens entirely, and /review-audit fed it
    // through a bare Number().
    for (const command of ["review-find", "review-audit"]) {
      const ctx = makeCtx(repo.dir);
      await assert.rejects(
        commands.get(command).handler("--max-tokens bogus", ctx),
        (error) => /invalid --max-tokens: bogus \(positive integer or "unlimited" required\)/.test(error.message),
      );
    }
  } finally {
    repo.cleanup();
  }
});

test("/review-find rejects an invalid --max-findings with the extension parser (dogfood F-50)", async () => {
  const repo = createTempGitRepo("pir-ext-maxf-");
  try {
    const { commands } = await loadExtension();
    const ctx = makeCtx(repo.dir);
    // "unlimited" must parse to null (no cap, #57) — the failure mode F-50
    // pinned is a bare Number() turning "unlimited" into NaN; the parser's own
    // error message proves the dedicated parser is on this path.
    await assert.rejects(
      commands.get("review-find").handler("--max-findings bogus", ctx),
      (error) => /invalid --max-findings: bogus \(positive integer or "unlimited" required\)/.test(error.message),
    );
  } finally {
    repo.cleanup();
  }
});

// A reviewer that reads the diff and finishes without recording candidates:
// one complete round, no verifier session, so the run's measured usage is
// exactly the scripted session's.
function measuredFindFactory(measured) {
  return {
    async createSession(config) {
      return {
        prompt: async () => {
          const readDiff = config.systemRole === "code reviewer";
          if (readDiff) {
            const tools = (name) => {
              const found = config.tools.find((tool) => tool.name === name);
              assert.ok(found, `missing tool ${name}`);
              return found;
            };
            await readWholeDiff(tools);
            const finish = config.tools.find((tool) => tool.name === "finish_round");
            await finish.execute({ summary: "Inspected the diff", nextFocus: [], needsMoreRounds: false });
          }
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        ...(measured ? { getUsage: () => ({ ...usage }) } : {}),
        dispose() {},
      };
    },
  };
}

async function usageFixture(measured, host) {
  const repo = createTempGitRepo("pir-ext-usage-");
  repo.write("src/counter.ts", "export const next = (n: number) => n + 1;\n");
  repo.commit("baseline");
  repo.write("src/counter.ts", "export const next = (n: number) => n + 2;\n");
  repo.commit("change");
  const { createAppContext } = await import("../../dist/app/context.js");
  const opener = (cwd) => createAppContext(cwd, { noSyncIndex: true, dbPath: path.join(repo.dir, "memory.sqlite"), factory: measuredFindFactory(measured) });
  const commands = new Map();
  const pi = {
    registerCommand: (name, options) => commands.set(name, options),
    ...(host ?? {}),
  };
  registerReviewCommands(pi, { createAppContext: opener });
  return { repo, commands };
}

test("/review-find appends one usage record to the host when the run measured usage", async () => {
  const records = [];
  const { repo, commands } = await usageFixture(true, { appendUsage: (record) => records.push(record) });
  try {
    const ctx = makeCtx(repo.dir);
    await commands.get("review-find").handler("--model zai-coding-cn/glm-5.3", ctx);
    assert.equal(records.length, 1, "exactly one record for the whole run");
    const record = records[0];
    assert.equal(record.kind, "pir-review");
    assert.equal(record.provider, "zai-coding-cn");
    assert.equal(record.model, "glm-5.3");
    assert.match(record.note, /^find: /);
    assert.equal(record.usage.totalTokens, 160);
    assert.equal(record.usage.cost.total, 0.01);
  } finally {
    repo.cleanup();
  }
});

test("/review-find appends nothing when the sessions report no usage", async () => {
  const records = [];
  const { repo, commands } = await usageFixture(false, { appendUsage: (record) => records.push(record) });
  try {
    const ctx = makeCtx(repo.dir);
    await commands.get("review-find").handler("", ctx);
    assert.equal(records.length, 0);
    assert.ok(ctx.notifications.some((n) => /review/i.test(n.message)), "the run itself still completes and reports");
  } finally {
    repo.cleanup();
  }
});

test("/review-find completes on hosts without appendUsage (pi < 1.8.0)", async () => {
  const { repo, commands } = await usageFixture(true, {});
  try {
    const ctx = makeCtx(repo.dir);
    await commands.get("review-find").handler("", ctx);
    assert.ok(ctx.notifications.length > 0, "the review ran to completion");
  } finally {
    repo.cleanup();
  }
});
