import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTempGitRepo, submitVerdictWithEvidence } from "../fixtures/helpers.js";
import { executePirCommand, UsageError } from "../../dist/cli/executor.js";
import { createAppContext } from "../../dist/app/context.js";

/**
 * `pir audit --resume <id|latest>` (ADR 0029 Part II) at its real surface:
 * the flag, the command an incomplete audit prints, and the JSON a consumer
 * reads a resumed audit from.
 */

const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };

// A fresh audit's limits are the flags' defaults whatever the shell running the suite exports: a `PIR_VERIFY_CONCURRENCY`,
// `PIR_MIN_CONFIDENCE` or `PIR_VERIFIER_MODEL` in it would fail the assertions on those defaults for reasons of their own
// (dogfood F-431, F-478). The test that needs a variable sets it itself, and puts the shell back.
for (const name of ["PIR_VERIFY_CONCURRENCY", "PIR_MIN_CONFIDENCE", "PIR_VERIFIER_MODEL"]) delete process.env[name];

function seed() {
  const repo = createTempGitRepo("pir-audit-resume-cli-");
  repo.write("src/a/util.ts", "export const id = (x) => x;\n");
  repo.write("src/b/calc.ts", "export const add = (a, b) => a + b;\n");
  repo.commit("code");
  return repo;
}

function scripted({ record = false } = {}) {
  const sessions = [];
  return {
    sessions,
    async createSession(config) {
      sessions.push(config.systemRole);
      return {
        async prompt(text) {
          const tools = (name) => {
            const found = config.tools.find((entry) => entry.name === name);
            assert.ok(found, `scripted session exposes ${name}`);
            return found;
          };
          if (config.systemRole === "code reviewer") {
            const owned = [...text.matchAll(/^- (\S+) \((?:from line \d+ to end|lines \d+-\d+)\)/gm)].map((match) => match[1]);
            for (const file of owned) await tools("read_code").execute({ path: file });
            if (record && owned[0] === "src/a/util.ts") {
              await tools("record_candidate").execute({
                title: "Unused guard", claim: "Snapshot defect reachable in the first unit", trigger: "normal operation",
                category: "correctness", severity: "P1",
                anchors: [{ path: owned[0], startLine: 1 }],
                evidence: [{ kind: "code", path: owned[0], startLine: 1, excerpt: "export const" }],
              });
            }
            await tools("finish_round").execute({ summary: `covered ${owned.join(", ")}`, nextFocus: [], needsMoreRounds: false });
            return;
          }
          await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "reachable at the pinned snapshot" }, "src/a/util.ts");
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        getUsage: () => ({ ...USAGE }),
        dispose() {},
      };
    },
  };
}

async function run(repo, argv, factory) {
  return executePirCommand([...argv, "--cwd", repo.dir, "--no-sync-index"], { dbPath: path.join(repo.dir, "memory.sqlite"), factory });
}

test("audit --resume: an incomplete audit prints the command that continues it, and the command continues the same run", async () => {
  const repo = seed();
  try {
    const first = await run(repo, ["audit", "--max-tokens", "1"], scripted({ record: true }));
    assert.equal(first.code, 0, "no --fail-on: an incomplete audit is reported, not failed");
    const runId = /run id: ([0-9a-f-]{36})/.exec(first.output)[1];
    assert.match(first.output, /stopped: token budget exhausted \(12 tokens\)/);
    assert.match(first.output, /audit incomplete: 1 candidates await verification; 1 files unreviewed\ncoverage is process accounting — "reviewed" means the allotted review sessions completed, not a guarantee that every defect was found\nresume: pir audit --resume [0-9a-f-]{36} --max-tokens 18\n/);

    // What cannot shape a resumed audit is a usage error, before any run is touched.
    const usage = (argv, pattern) => assert.rejects(run(repo, argv, scripted()), (error) => error instanceof UsageError && pattern.test(error.message));
    await usage(["audit", "--resume-force"], /needs --resume/);
    await usage(["audit", "--dry-run", "--resume", "latest"], /audit --dry-run previews the scope only; --resume shapes a real run/);
    await usage(["audit", "--resume", "latest", "--max-rounds", "3"], /audit has no global round limit/);
    await usage(["audit", "--resume", "nope"], /unknown run: nope is not a run of this project/);
    await usage(["audit", "--resume", "latest"], /has already spent 12 tokens, and tokens are cumulative across a resume: --max-tokens must be above that or unlimited \(try --max-tokens 18\)/);

    // Raised, `latest` names the run, and the same run goes on to completion.
    const second = await run(repo, ["audit", "--resume", "latest", "--max-tokens", "100"], scripted());
    assert.equal(second.code, 0);
    assert.match(second.output, /stopped: audit discovery complete\nrun verdict: incorrect\nrun id: [0-9a-f-]{36} \(continued with --resume; the lines above describe the whole run, earlier segments included\)\n/);
    assert.doesNotMatch(second.output, /resume: |audit incomplete/, "nothing is left to continue, so nothing suggests it");
    assert.ok(second.output.includes(runId), "the same run id");

    // A completed audit cannot be continued.
    await usage(["audit", "--resume", runId], /is complete: there is nothing to continue, and its findings stand as they are/);
    await usage(["audit", "--resume", "latest"], /no audit can be resumed in this project/);
  } finally { repo.cleanup(); }
});

test("audit --resume --json: the envelope says the run was continued and carries the whole run", async () => {
  const repo = seed();
  try {
    const first = JSON.parse((await run(repo, ["audit", "--json", "--max-tokens", "1"], scripted({ record: true }))).output);
    assert.equal(first.data.incomplete, true);
    assert.match(first.data.stoppedBecause, /^token budget exhausted/);
    assert.equal(first.data.run.resumed, false);
    assert.equal(first.data.run.limits.maxTokens, 1);
    assert.equal(first.data.run.limits.maxRounds, null, "an audit has no round limit");
    assert.equal(first.data.resume, `pir audit --resume ${first.data.run.id} --max-tokens 18`);
    assert.equal(first.data.pendingCandidates, 1);

    const second = JSON.parse((await run(repo, ["audit", "--json", "--resume", first.data.run.id, "--max-tokens", "100"], scripted())).output);
    assert.equal(second.data.run.id, first.data.run.id, "one run, one id");
    assert.equal(second.data.run.resumed, true);
    assert.equal(second.data.incomplete, false);
    assert.equal(second.data.run.limits.maxTokens, 100, "the stop policy the resumed segment ran under");
    assert.equal(second.data.resume, null);
    assert.equal(second.data.findings.length, 1, "the queued candidate was verified in place");
    assert.equal(second.data.findings[0].status, "confirmed");
    assert.equal(second.data.usage.totalTokens, 3 * USAGE.totalTokens, "every session of both segments, together: the first unit's reviewer, the candidate's verifier and the second unit's reviewer");
  } finally { repo.cleanup(); }
});

test("audit --resume: the environment names no model and no limit — PIR_VERIFIER_MODEL, PIR_VERIFY_CONCURRENCY and PIR_MIN_CONFIDENCE in the resuming shell are not read (dogfood F-392)", async () => {
  const repo = seed();
  const saved = { verifier: process.env.PIR_VERIFIER_MODEL, concurrency: process.env.PIR_VERIFY_CONCURRENCY, confidence: process.env.PIR_MIN_CONFIDENCE };
  try {
    const first = JSON.parse((await run(repo, ["audit", "--json", "--max-tokens", "1"], scripted({ record: true }))).output);
    assert.equal(first.data.run.limits.verifyConcurrency, 1);
    assert.equal(first.data.run.limits.minConfidence, 0);

    process.env.PIR_VERIFIER_MODEL = "ambient/verifier";
    process.env.PIR_VERIFY_CONCURRENCY = "not-a-number";
    process.env.PIR_MIN_CONFIDENCE = "0.9";
    const second = JSON.parse((await run(repo, ["audit", "--json", "--resume", first.data.run.id, "--max-tokens", "100"], scripted())).output);
    assert.equal(second.data.run.resumed, true, second.output);
    assert.equal(second.data.run.limits.verifyConcurrency, 1, "the run's own verifier concurrency is inherited");
    assert.equal(second.data.run.limits.minConfidence, 0, "as is its own confidence threshold");
    assert.equal(second.data.incomplete, false);

    // What the resumed segment recorded of itself is the run's own: no verifier model was asked for.
    const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "memory.sqlite") });
    try {
      assert.equal(ctx.memory.checkpoints.load(first.data.run.id).checkpoint.identity.verifierModel, null);
    } finally { ctx.memory.close(); }
  } finally {
    for (const [name, value] of [["PIR_VERIFIER_MODEL", saved.verifier], ["PIR_VERIFY_CONCURRENCY", saved.concurrency], ["PIR_MIN_CONFIDENCE", saved.confidence]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    repo.cleanup();
  }
});

test("audit coverage: --resume is refused — the coverage lane reads a recorded ledger and continues nothing (dogfood F-354)", async () => {
  const repo = seed();
  try {
    // Before this guard the flags were ignored in silence: the ledger printed, exit 0, and nothing was continued.
    await assert.rejects(run(repo, ["audit", "coverage", "--latest", "--resume", "abc"], scripted()), /--resume continues a stopped audit run; audit coverage reads a recorded ledger — run `pir audit --resume <run-id>` to continue the audit/);
    await assert.rejects(run(repo, ["audit", "coverage", "--latest", "--resume-force"], scripted()), /--resume continues a stopped audit run; audit coverage reads a recorded ledger/);
  } finally { repo.cleanup(); }
});
