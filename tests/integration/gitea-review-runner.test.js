import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { executePirCommand } from "../../dist/cli/executor.js";
import { giteaFindArgv } from "../../dist/gitea/orchestrator.js";
import { createTempGitRepo, submitVerdictWithEvidence } from "../fixtures/helpers.js";

/**
 * The argv the Gitea PR-review lane hands to `find`, model-free (dogfood
 * F-230). `find` has no default token ceiling (ADR 0006, as amended), and a
 * webhook review has no command line an operator could add `--max-tokens` to,
 * so the trigger policy's `maxTokens` is the lane's only token bound: the
 * shape tests pin when the flag is present, and the executor tests run the
 * real `find` command path on that exact argv with scripted sessions.
 */

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

function policy(over = {}) {
  return { baseBranches: ["main"], wipPrefixes: [], skipLabels: [], maxFindings: 10, maxTokens: null, model: null, ...over };
}

/** Per-session usage: 120 measured total tokens, so any ceiling below that is crossed by one session. */
const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120, cost: 0, durationMs: 1, toolCalls: 2, repeatedToolCalls: 0 };

/** Scripted sessions: the reviewer reads the changed hunk and records one candidate, the verifier confirms it. */
function scriptedFactory() {
  const sessions = { reviewer: 0, verifier: 0 };
  return {
    sessions,
    async createSession(config) {
      const tool = (name) => {
        const found = config.tools.find((entry) => entry.name === name);
        assert.ok(found, `missing tool ${name}`);
        return found;
      };
      const reviewer = config.systemRole === "code reviewer";
      sessions[reviewer ? "reviewer" : "verifier"] += 1;
      return {
        async prompt() {
          if (reviewer) {
            await tool("get_change").execute({ path: "src/pay.ts", hunkIndex: 0 });
            const recorded = await tool("record_candidate").execute({
              title: "retry quota consumed without remote attempt",
              claim: "retry quota is consumed without an actual remote gateway attempt",
              trigger: "gateway exception before charge",
              category: "correctness",
              severity: "P1",
              anchors: [{ path: "src/pay.ts", startLine: 1 }],
              evidence: [{ kind: "code", path: "src/pay.ts", startLine: 1, excerpt: "consumeQuota()" }],
            });
            assert.ok(!recorded.text.startsWith("ERROR"), recorded.text);
            await tool("finish_round").execute({ summary: "traced the retry path", nextFocus: [], needsMoreRounds: false });
          } else {
            await submitVerdictWithEvidence(tool, { verdict: "confirmed", rationale: "consumeQuota runs before the gateway call" }, "src/pay.ts");
          }
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        getUsage: () => ({ ...usage }),
        dispose() {},
      };
    },
  };
}

function sandbox(t) {
  // Keep the executor away from the user's config and state, like the CLI tests do.
  const previous = {
    PIR_CONFIG_DIR: process.env.PIR_CONFIG_DIR,
    PIR_STATE_ROOT: process.env.PIR_STATE_ROOT,
    PIR_NO_WIZARD: process.env.PIR_NO_WIZARD,
  };
  const root = mkdtempSync(path.join(tmpdir(), "pir-gitea-runner-cfg-"));
  process.env.PIR_CONFIG_DIR = path.join(root, "config");
  process.env.PIR_STATE_ROOT = path.join(root, "state");
  process.env.PIR_NO_WIZARD = "1";
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
}

/** Run the lane's exact `find` argv through the real executor against a one-hunk temp repo. */
async function reviewWith(policyValue) {
  const repo = createTempGitRepo("pir-gitea-runner-");
  const dbPath = path.join(repo.dir, "memory.sqlite");
  try {
    repo.write("src/pay.ts", "export function retry(): void {}\n");
    const base = repo.commit("init");
    repo.write("src/pay.ts", "export function retry(): void { consumeQuota(); }\n");
    const head = repo.commit("introduce bug");
    const factory = scriptedFactory();
    const result = await executePirCommand(giteaFindArgv(repo.dir, { base, head, policy: policyValue }), { dbPath, factory, onLog: () => {} });
    return { code: result.code, data: JSON.parse(result.output).data, sessions: factory.sessions };
  } finally {
    repo.cleanup();
  }
}

test("gitea review argv: no policy maxTokens means no --max-tokens — the review runs with no token ceiling", () => {
  const argv = giteaFindArgv("/srv/wt", { base: BASE, head: HEAD, policy: policy() });
  assert.deepEqual(argv, ["--cwd", "/srv/wt", "find", "--base", BASE, "--head", HEAD, "--json", "--max-findings", "10"]);
});

test("gitea review argv: a policy maxTokens becomes --max-tokens <n>, beside maxFindings' --max-findings", () => {
  const argv = giteaFindArgv("/srv/wt", {
    base: BASE,
    head: HEAD,
    policy: policy({ maxFindings: 5, maxTokens: 2_000_000, model: "provider/model:max" }),
  });
  assert.deepEqual(argv, [
    "--cwd", "/srv/wt", "find", "--base", BASE, "--head", HEAD, "--json",
    "--max-findings", "5", "--max-tokens", "2000000", "--model", "provider/model:max",
  ]);
});

test("gitea review runner: the default policy's argv completes with no budget stop (no default token ceiling)", async (t) => {
  sandbox(t);
  const { code, data, sessions } = await reviewWith(policy());
  assert.equal(code, 0);
  assert.equal(sessions.reviewer, 1);
  assert.equal(sessions.verifier, 1, "the candidate is verified: no ceiling refused the admission");
  assert.equal(data.stoppedBecause, "reviewer signaled completion");
  assert.equal(data.incomplete, false);
  assert.equal(data.pendingCandidates, 0);
  assert.equal(data.findings.length, 1);
  // Both sessions ran (240 measured tokens in total): nothing stopped the
  // run, because the argv carries no ceiling.
  assert.equal(data.usage.totalTokens, 240);
});

test("gitea review runner: a policy maxTokens is a hard ceiling — the run stops before verifying and reports the stop", async (t) => {
  sandbox(t);
  const { code, data, sessions } = await reviewWith(policy({ maxTokens: 100 }));
  assert.equal(code, 0, "--fail-on defaults to none, so an incomplete run still exits 0");
  assert.equal(sessions.reviewer, 1);
  assert.equal(sessions.verifier, 0, "the explicit ceiling refuses the verifier admission");
  assert.equal(data.stoppedBecause, "token budget exhausted (120 tokens)");
  assert.equal(data.incomplete, true);
  assert.equal(data.pendingCandidates, 1);
  assert.equal(data.findings.length, 0);
});
