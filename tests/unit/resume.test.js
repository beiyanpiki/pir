import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createTempGitRepo } from "../fixtures/helpers.js";
import {
  RESUME_HEARTBEAT_STALE_MS,
  compareResumeIdentity,
  formatTokens,
  resolveResume,
  ResumeRefusedError,
  resumeCommand,
  shellQuote,
  suggestResumeLimits,
  wouldStopMessage,
} from "../../dist/core/resume.js";
import { captureRunIdentity, isFindLoopState, isRunCheckpoint, RUN_CHECKPOINT_SCHEMA_VERSION } from "../../dist/core/run-checkpoint.js";

const RUN = "11111111-1111-4111-8111-111111111111";
const NOW = 1_800_000_000_000;

// resolveResume checks that the run's two commits are in the repository it is given, so the runs here name real commits of a real repository.
const repo = createTempGitRepo("pir-resume-");
repo.write("a.txt", "one\n");
const BASE = repo.commit("base");
repo.write("a.txt", "two\n");
const HEAD = repo.commit("head");
after(() => repo.cleanup());

function identity(over = {}) {
  return captureRunIdentity({
    mode: "change", base: BASE, head: HEAD, model: "model/one", verifierModel: "model/verify",
    plugins: [], projectRulesHash: null, backgroundSha256: null,
    ...over,
  });
}

function limits(over = {}) {
  return { maxRounds: 12, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0, ...over };
}

function checkpoint(over = {}) {
  return {
    schemaVersion: RUN_CHECKPOINT_SCHEMA_VERSION,
    mode: "change",
    identity: identity(),
    startedAt: NOW - 1000,
    round: 12,
    stoppedBecause: "max rounds reached (12)",
    limits: limits(),
    options: { angles: [], slices: "auto", pluginMode: "auto", manualPlugins: [] },
    resumes: [],
    budget: { spentTokens: 85_000_000, spentInputTokens: 80_000_000, spentReviewerInput: 70_000_000, spentVerifierInput: 10_000_000, usage: null, missingUsage: true, priorDurationMs: 60_000 },
    sessions: [],
    loop: { needsReview: true, coveragePasses: 0, sliceFailures: [], review: { round: 12, dryRounds: 0, focus: [], priorSummary: undefined, investigationFeedback: [], rounds: [], stoppedBecause: "max rounds reached (12)" }, errors: { verificationErrors: 0, uncertaintyReasons: {} }, known: [], pending: [], verified: [], changeCoverage: { paged: [], delivered: [], deliveryOnly: [], reads: [] } },
    ...over,
  };
}

function runRow(over = {}) {
  return { id: RUN, projectId: "p", mode: "change", base: "b", head: "h", target: null, startedAt: NOW - 1000, finishedAt: NOW - 10, status: "incomplete", rounds: 12, candidates: 0, confirmed: 0, rejected: 0, uncertain: 0, notes: null, updatedAt: NOW - 10, ...over };
}

/** A project database with just what resolveResume reads. */
function memoryWith({ row = runRow(), stored = checkpoint(), resumable = true, latest = RUN } = {}) {
  return {
    findings: { runById: (id) => (id === row.id ? row : null) },
    checkpoints: {
      load: (id) => (id === row.id && stored ? { runId: id, schemaVersion: stored.schemaVersion, round: stored.round, resumable, checkpoint: stored, updatedAt: NOW } : null),
      latestResumableRunId: () => latest,
    },
  };
}

const request = (over = {}) => ({ selector: RUN, mode: "change", repoRoot: repo.dir, force: false, overrides: {}, given: {}, now: NOW, ...over });

// ---------------------------------------------------------------------------
// Identity: every input must match; the build is reported, not refused.
// ---------------------------------------------------------------------------

test("compareResumeIdentity: the run's own inputs pass; a different build is reported and nothing else", () => {
  const stored = identity();
  const same = compareResumeIdentity(stored, identity());
  assert.deepEqual(same, { mismatches: [], buildChanged: null });

  const otherBuild = { ...identity(), build: { version: identity().build.version, digest: "f".repeat(64) } };
  const compared = compareResumeIdentity(stored, otherBuild);
  assert.deepEqual(compared.mismatches, [], "a rebuilt pir is not a reason to refuse a resume");
  assert.deepEqual(compared.buildChanged, { from: stored.build.digest, to: "f".repeat(64) });
});

test("compareResumeIdentity: a run that started on the provider's default, resumed from a shell that now resolves a model — the refusal says where the model comes from and the way out (dogfood F-381)", () => {
  const stored = { ...identity(), model: null };
  const { mismatches } = compareResumeIdentity(stored, identity({ model: "ambient/model" }));
  assert.deepEqual(mismatches, ["model: the run started with none (its provider's own default), and this shell resolves ambient/model — from PIR_MODEL or pi's settings, since no --model was given; the run's rounds would run on another model: unset it to continue the run, or start a new run for it"]);
});

test("compareResumeIdentity: each differing input is named with both values", () => {
  const plugins = [{ name: "typescript", version: "1.2.0", activation: "markers", title: "TypeScript", markerFiles: [], reviewerGuidance: "", verifierGuidance: "" }];
  const storedWithPack = identity({ plugins, projectRulesHash: "ab12cd34ef56", backgroundSha256: "9876fedcba54" });
  const otherHead = "f".repeat(40);
  const current = identity({ head: otherHead, model: "model/two", verifierModel: null, plugins, projectRulesHash: "0000ffff0000", backgroundSha256: null });
  const { mismatches } = compareResumeIdentity(storedWithPack, current);
  assert.equal(mismatches.length, 5, "head, model, verifierModel, rules and background each differ once; plugins and base are the same");
  assert.equal(mismatches[0], `head: the run started with ${HEAD}, this invocation resolves ${otherHead}`);
  assert.match(mismatches[1], /^model: the run started with model\/one, this invocation resolves model\/two$/);
  assert.match(mismatches[2], /^verifierModel: the run started with model\/verify, this invocation resolves none$/);
  assert.match(mismatches[3], /^project rules: the run started with rules ab12cd34ef56, this invocation resolves 0000ffff0000 — resume with the rule files the run had, or start a new run$/);
  assert.match(mismatches[4], /^user background: the run started with one \(sha256 9876fedcba54\) — pass the same text with --background or --background-file to resume$/);

  const packsChanged = compareResumeIdentity(storedWithPack, identity({ projectRulesHash: "ab12cd34ef56", backgroundSha256: "9876fedcba54" })).mismatches;
  assert.equal(packsChanged.length, 1);
  assert.match(packsChanged[0], /^language packs: the run started with \[typescript@1\.2\.0:markers\], this invocation resolves \[\] — no longer active: typescript@1\.2\.0:markers$/);
  assert.match(compareResumeIdentity(identity(), identity({ backgroundSha256: "111122223333" })).mismatches[0], /^user background: the run started without one, this invocation passes one — resume without --background, or start a new run$/);
  assert.match(compareResumeIdentity(identity({ projectRulesHash: "ab12" }), identity()).mismatches[0], /^project rules: the run started with rules ab12, this invocation applies none — resume with the rule files the run had, or start a new run$/);
});

// ---------------------------------------------------------------------------
// Suggestions: raise only the ceiling that ended the run.
// ---------------------------------------------------------------------------

test("suggestResumeLimits: the ceiling that stopped the run is raised halfway again", () => {
  const base = { mode: "change", limits: limits(), roundsUsed: 12, tokensSpent: 85_000_000, reported: 4 };
  assert.deepEqual(suggestResumeLimits({ ...base, stoppedBecause: "max rounds reached (12)" }), { maxRounds: 18 });
  assert.deepEqual(suggestResumeLimits({ ...base, roundsUsed: 2, limits: limits({ maxRounds: 2 }), stoppedBecause: "max rounds reached (2)" }), { maxRounds: 4 }, "a floor of two more rounds");
  // Never below what the run already used (dogfood F-287): coverage passes run past --max-rounds, so more rounds may be used than the ceiling says.
  assert.deepEqual(suggestResumeLimits({ ...base, roundsUsed: 5, limits: limits({ maxRounds: 2 }), stoppedBecause: "converged: no new information in the last rounds" }), { maxRounds: 8 }, "five rounds used: the raise starts from five");
  assert.deepEqual(suggestResumeLimits({ ...base, roundsUsed: 5, limits: limits({ maxRounds: 2 }), stoppedBecause: "max rounds reached (2)" }), { maxRounds: 8 });
  assert.match(
    wouldStopMessage(RUN, "max rounds reached (2)", { ...base, roundsUsed: 5, limits: limits({ maxRounds: 2 }), stoppedBecause: "max rounds reached (2)" }),
    /has already run 5 round\(s\), and rounds are cumulative across a resume: --max-rounds must be above 5 \(try --max-rounds 8\)$/,
    "the refusal's suggestion clears the rounds already run",
  );
  // The cap too: findings reported above the cap — a limit lowered on resume, or rows re-decided between segments — are cleared by the raise.
  // A capped run at its round cap gets rounds too (dogfood F-301): the loop checks the cap before the round limit.
  assert.deepEqual(suggestResumeLimits({ ...base, reported: 25, stoppedBecause: "max findings reached (10)" }), { maxFindings: 35, maxRounds: 18 });
  // At its round cap too: the resume would be refused for its rounds the moment the ceiling is raised (dogfood F-301).
  assert.deepEqual(suggestResumeLimits({ ...base, limits: limits({ maxTokens: 100_000_000 }), stoppedBecause: "token budget exhausted (100000000 tokens)" }), { maxTokens: 150_000_000, maxRounds: 18 });
  assert.deepEqual(suggestResumeLimits({ ...base, limits: limits({ maxTokens: 170_000_000 }), stoppedBecause: "token budget exhausted (170000000 tokens)", tokensSpent: 85_000_000 }), { maxTokens: 255_000_000, maxRounds: 18 }, "never below the ceiling that already failed");
  assert.deepEqual(suggestResumeLimits({ ...base, stoppedBecause: "max findings reached (10)" }), { maxFindings: 20, maxRounds: 18 });
  assert.deepEqual(suggestResumeLimits({ ...base, stoppedBecause: "max findings reached (40)", limits: limits({ maxFindings: 40 }) }), { maxFindings: 50, maxRounds: 18 });
  assert.deepEqual(suggestResumeLimits({ ...base, roundsUsed: 3, stoppedBecause: "max findings reached (10)" }), { maxFindings: 20 }, "a round left: only the cap");
  // Queued work with no round left to do it in needs rounds, whatever the wording.
  assert.deepEqual(suggestResumeLimits({ ...base, stoppedBecause: "converged: no new information in the last rounds" }), { maxRounds: 18 });
  // Rounds left, or a clock that starts over: nothing to raise. A run stopped by its wall clock at its round cap still needs the rounds: the loop would refuse it there first.
  assert.deepEqual(suggestResumeLimits({ ...base, roundsUsed: 3, stoppedBecause: "converged: no new information in the last rounds" }), {});
  assert.deepEqual(suggestResumeLimits({ ...base, roundsUsed: 3, stoppedBecause: "wall-clock budget exhausted (600s)" }), {});
  assert.deepEqual(suggestResumeLimits({ ...base, stoppedBecause: "wall-clock budget exhausted (600s)" }), { maxRounds: 18 });
  assert.deepEqual(suggestResumeLimits({ ...base, mode: "audit", limits: limits({ maxRounds: null }), stoppedBecause: "wall-clock budget exhausted (600s)" }), {});
});

test("suggestResumeLimits: a spent token ceiling is raised whatever the stop reason says; a reviewer's completion needs no rounds", () => {
  const base = { mode: "change", roundsUsed: 2, tokensSpent: 24, usageComplete: true, reported: 0, limits: limits({ maxRounds: 2, maxTokens: 20 }) };
  // Completion outranks the ceiling as the loop's reason, and the ceiling is what refused the coverage pass the run still owes (dogfood F-276).
  assert.deepEqual(suggestResumeLimits({ ...base, stoppedBecause: "reviewer signaled completion" }), { maxTokens: 36 }, "no rounds: a coverage pass bypasses the round limit");
  // The cap that stopped it, the rounds its queued work has none of — the loop checks the cap before the round limit, so the cap alone would be refused for the rounds (dogfood F-301) — and the ceiling that refuses what follows.
  assert.deepEqual(suggestResumeLimits({ ...base, stoppedBecause: "max findings reached (10)", limits: limits({ maxRounds: 2, maxTokens: 20, maxFindings: 10 }), reported: 10 }), { maxFindings: 20, maxRounds: 4, maxTokens: 36 });
  assert.deepEqual(suggestResumeLimits({ ...base, roundsUsed: 1, tokensSpent: 0, stoppedBecause: "max findings reached (10)", limits: limits({ maxRounds: 2, maxTokens: null, maxFindings: 10 }), reported: 10 }), { maxFindings: 20 }, "a round left and no ceiling spent: only the cap");
  assert.deepEqual(suggestResumeLimits({ ...base, tokensSpent: 19, stoppedBecause: "reviewer signaled completion" }), {}, "a ceiling not spent raises nothing");
  assert.match(
    wouldStopMessage(RUN, "reviewer signaled completion", { ...base, stoppedBecause: "reviewer signaled completion" }),
    /^run 11111111-1111-4111-8111-111111111111 stopped because reviewer signaled completion with its token ceiling spent and diff still unread: the coverage pass a resume would run needs --max-tokens above 24 tokens or unlimited \(try --max-tokens 36\)$/,
  );
});

test("resumeCommand: what a resume cannot inherit is repeated, quoted for a shell (dogfood F-274)", () => {
  assert.equal(resumeCommand(RUN, { maxRounds: 18 }, "change", { rule: "docs/review-rules.md", background: "Focus on the payment flow's error paths" }),
    `pir find --resume ${RUN} --max-rounds 18 --rule 'docs/review-rules.md' --background 'Focus on the payment flow'\\''s error paths'`);
  assert.equal(resumeCommand(RUN, {}, "change", { backgroundFile: "context/billing.md" }), `pir find --resume ${RUN} --background-file 'context/billing.md'`);
  assert.equal(shellQuote("plain path.md"), "'plain path.md'");
  // A background with line breaks keeps the printed command on one line: `$'…'` (dogfood F-388). That bash reads it back as the text it was is the next test's.
  const text = "first line\nit's a second \\ line\nthird";
  const twoLines = resumeCommand(RUN, {}, "change", { background: text });
  assert.ok(!twoLines.includes("\n"), "the command is one line");
  assert.equal(twoLines, `pir find --resume ${RUN} --background $'first line\\nit\\'s a second \\\\ line\\nthird'`);
  assert.equal(shellQuote("it's"), "'it'\\''s'", "an embedded quote is closed, escaped and reopened");
});

// Bash is not on every host this suite runs on: Windows has none on PATH, nor does a minimal container (dogfood F-501).
const bashOnPath = (() => {
  try {
    execFileSync("bash", ["-c", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test("resumeCommand: bash reads a background with line breaks back as the text it was (dogfood F-388)", { skip: bashOnPath ? false : "bash is not on PATH" }, () => {
  const text = "first line\nit's a second \\ line\nthird";
  const command = resumeCommand(RUN, {}, "change", { background: text });
  assert.equal(execFileSync("bash", ["-c", `printf '%s' ${command.slice(command.indexOf("--background ") + "--background ".length)}`], { encoding: "utf8" }), text, "bash reads the text back as it was");
});

test("resumeCommand: the command an incomplete result prints", () => {
  assert.equal(resumeCommand(RUN, { maxRounds: 18 }, "change"), `pir find --resume ${RUN} --max-rounds 18`);
  assert.equal(resumeCommand(RUN, { maxTokens: null }, "audit"), `pir audit --resume ${RUN} --max-tokens unlimited`);
  assert.equal(resumeCommand(RUN, { maxFindings: 20 }, "audit"), `pir audit --resume ${RUN} --max-findings 20`);
  assert.equal(resumeCommand(RUN, {}, "change"), `pir find --resume ${RUN}`);
});

// ---------------------------------------------------------------------------
// resolveResume: what is refused, before any session exists.
// ---------------------------------------------------------------------------

test("resolveResume: a run that cannot be continued is refused with the reason", async () => {
  await assert.rejects(resolveResume(memoryWith({ stored: null }), request()), /has no checkpoint to continue from/);
  await assert.rejects(resolveResume(memoryWith({ stored: { ...checkpoint(), schemaVersion: 7 } }), request()), /cannot read \(schema 7/);
  // The identity is compared before anything starts, so a payload without one is not a checkpoint this build can read (dogfood F-283).
  assert.equal(isRunCheckpoint({ ...checkpoint(), identity: undefined }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint(), identity: { ...identity(), plugins: "typescript" } }), false);
  // … as are the parts of it the comparison and the resumed options read (dogfood F-348).
  assert.equal(isRunCheckpoint({ ...checkpoint(), identity: { ...identity(), build: undefined } }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint(), identity: { ...identity(), head: undefined } }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint(), options: undefined }), false);
  // … and every field of it the comparison reads is of its kind, as is every limit the resume inherits: a missing one would be compared — a raw error — or inherited as none (dogfood F-416).
  assert.equal(isRunCheckpoint({ ...checkpoint(), identity: { ...identity(), projectRulesHash: 5 } }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint(), identity: { ...identity(), plugins: ["typescript", 7] } }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint(), limits: { ...limits(), maxFindings: undefined } }), false);
  assert.equal(isRunCheckpoint({ ...checkpoint(), limits: { ...limits(), maxRounds: "3" } }), false);
  await assert.rejects(resolveResume(memoryWith({ stored: { ...checkpoint(), limits: { ...limits(), maxTokens: undefined } } }), request()), /cannot read \(schema 1: its content is not a checkpoint/);
  await assert.rejects(resolveResume(memoryWith({ stored: { ...checkpoint(), identity: undefined } }), request()), /cannot read \(schema 1/);
  await assert.rejects(resolveResume(memoryWith({ resumable: false, row: runRow({ status: "completed" }) }), request()), /is complete: there is nothing to continue/);
  // Incomplete with nothing a resume can pick up: a run whose reviewer signaled completion with an empty queue, whatever stop reason it carries (the cap is checked before completion).
  await assert.rejects(resolveResume(memoryWith({ resumable: false, stored: checkpoint({ stoppedBecause: "max findings reached (10)" }) }), request()), /has nothing a resume can continue: its reviewer signaled completion/);
  await assert.rejects(resolveResume(memoryWith({ row: runRow({ mode: "audit" }) }), request()), /is an audit: continue it with `pir audit --resume/);
  await assert.rejects(resolveResume(memoryWith({ latest: null }), request({ selector: "latest" })), /no change review can be resumed in this project/);
  await assert.rejects(
    resolveResume({ findings: { runById: () => null }, checkpoints: { load: () => null, latestResumableRunId: () => null } }, request()),
    /unknown run/,
  );
});

test("resolveResume: a run whose heartbeat is fresh looks live; a stale one, or --resume-force, continues", async () => {
  const live = memoryWith({ row: runRow({ status: "running", finishedAt: null, updatedAt: NOW - 30_000 }) });
  await assert.rejects(resolveResume(live, request()), (error) => error instanceof ResumeRefusedError && /looks live — its heartbeat is 30s old/.test(error.message));
  await assert.rejects(resolveResume(live, request({ force: false })), /--resume-force/);

  const dead = memoryWith({ row: runRow({ status: "running", finishedAt: null, updatedAt: NOW - RESUME_HEARTBEAT_STALE_MS }) });
  assert.equal((await resolveResume(dead, request())).run.id, RUN);
  assert.equal((await resolveResume(live, request({ force: true }))).run.id, RUN, "--resume-force skips the liveness check");
  // A row from before the heartbeat existed cannot say how old it is: not fresh, so not live.
  const ancient = memoryWith({ row: runRow({ status: "running", finishedAt: null, updatedAt: null }) });
  assert.equal((await resolveResume(ancient, request())).run.id, RUN);
  // An ended run is not executing, whatever its heartbeat says.
  const ended = memoryWith({ row: runRow({ status: "incomplete", updatedAt: NOW - 1 }) });
  assert.equal((await resolveResume(ended, request())).run.id, RUN);
});

test("resolveResume: limits are inherited, and only what the request raises changes", async () => {
  const plan = await resolveResume(memoryWith(), request());
  assert.deepEqual(plan.limits, limits(), "nothing raised: the run's own stop policy");
  assert.equal(plan.model, "model/one", "not given, the run's model is inherited");
  assert.equal(plan.verifierModel, "model/verify");
  assert.equal(plan.segment, 1);

  const raised = await resolveResume(memoryWith(), request({ overrides: { maxRounds: 24, maxTokens: 150_000_000, maxFindings: null, verifyConcurrency: 4 } }));
  assert.deepEqual(raised.limits, limits({ maxRounds: 24, maxTokens: 150_000_000, maxFindings: null, verifyConcurrency: 4 }));
  // An explicit "unlimited" is a raise too, where the run had a ceiling.
  const unlimited = await resolveResume(memoryWith({ stored: checkpoint({ limits: limits({ maxTokens: 1000 }) }) }), request({ overrides: { maxTokens: null } }));
  assert.equal(unlimited.limits.maxTokens, null);

  const third = await resolveResume(memoryWith({ stored: checkpoint({ resumes: [{}, {}] }) }), request());
  assert.equal(third.segment, 3, "the segment number counts the earlier resumes");
});

test("resolveResume: the commits and the model must be the run's own", async () => {
  const stored = checkpoint();

  // Inherited: no flags, the run's own commits.
  assert.equal((await resolveResume(memoryWith({ stored }), request())).checkpoint.identity.head, HEAD);
  // Given and equal, by branch name or sha.
  await resolveResume(memoryWith({ stored }), request({ given: { base: "main~1", head: "main" } }));
  await resolveResume(memoryWith({ stored }), request({ given: { base: BASE, head: HEAD } }));
  // Given and different: refused, naming both.
  await assert.rejects(resolveResume(memoryWith({ stored }), request({ given: { head: BASE } })), /head differs from the run's: run .* reviews head [0-9a-f]{40}, the request names [0-9a-f]{40}/);
  // Not in this repository at all: the run's own change is not here to review.
  const elsewhere = createTempGitRepo("pir-resume-elsewhere-");
  try {
    await assert.rejects(
      resolveResume(memoryWith({ stored }), request({ repoRoot: elsewhere.dir })),
      /reviews commit [0-9a-f]{10}, which this repository does not have/,
    );
  } finally { elsewhere.cleanup(); }

  // The model: given, it must match; not given, it is the run's.
  await assert.rejects(resolveResume(memoryWith(), request({ given: { model: "model/two" } })), /model differs from the run's: run .* ran with model\/one, the request asks for model\/two/);
  await assert.rejects(resolveResume(memoryWith(), request({ given: { verifierModel: "model/other" } })), /verifierModel differs from the run's/);
  await resolveResume(memoryWith(), request({ given: { model: "model/one", verifierModel: "model/verify" } }));
});

test("resolveResume: an audit has no rounds to raise", async () => {
  const stored = checkpoint({ mode: "audit", identity: identity({ mode: "audit", base: null }), limits: limits({ maxRounds: null }) });
  const row = runRow({ mode: "audit", base: null });
  await assert.rejects(resolveResume(memoryWith({ stored, row }), request({ mode: "audit", overrides: { maxRounds: 30 } })), /an audit has no round limit/);
});

// ---------------------------------------------------------------------------
// The preflight's message, the token format and the loop-state guard.
// ---------------------------------------------------------------------------

const standing = (over = {}) => ({ mode: "change", stoppedBecause: null, roundsUsed: 12, limits: limits(), tokensSpent: 85_000_000, usageComplete: true, reported: 4, ...over });

test("wouldStopMessage: each way a resume would stop at once names the limit that moves it", () => {
  assert.equal(
    wouldStopMessage(RUN, "max rounds reached (12)", standing()),
    `run ${RUN} has already run 12 round(s), and rounds are cumulative across a resume: --max-rounds must be above 12 (try --max-rounds 18)`,
  );
  // What the new ceiling has to clear is what was already spent — estimated where a session reported no usage — and the suggestion is the exact number the flag takes, never an abbreviation it would reject.
  assert.equal(
    wouldStopMessage(RUN, "token budget exhausted (85000000 tokens)", standing({ roundsUsed: 5, limits: limits({ maxTokens: 85_000_000 }), usageComplete: false })),
    `run ${RUN} has already spent ~85.0M tokens, and tokens are cumulative across a resume: --max-tokens must be above that or unlimited (try --max-tokens 127500000)`,
  );
  // A run standing at more than one ceiling is told of every raise at once: the loop checks the findings cap before the round limit and the budget last, so its reason names the first of them, and raising that alone is refused again for the next (dogfood F-321).
  assert.equal(
    wouldStopMessage(RUN, "token budget exhausted (85000000 tokens)", standing({ limits: limits({ maxTokens: 85_000_000 }) })),
    `run ${RUN} has already spent 85.0M tokens, and tokens are cumulative across a resume: --max-tokens must be above that or unlimited, and no round is left to spend them in: --max-rounds must be above 12 (try --max-rounds 18 --max-tokens 127500000)`,
  );
  assert.equal(
    wouldStopMessage(RUN, "max rounds reached (12)", standing({ limits: limits({ maxTokens: 85_000_000 }) })),
    `run ${RUN} has already run 12 round(s), and rounds are cumulative across a resume: --max-rounds must be above 12 (try --max-rounds 18 --max-tokens 127500000)`,
  );
  assert.equal(
    wouldStopMessage(RUN, "max findings reached (10)", standing({ limits: limits({ maxFindings: 10 }) })),
    `run ${RUN} reached its --max-findings cap of 10 with work still queued: raise --max-findings or pass --max-findings unlimited, and no round is left to verify what the cap lets in: --max-rounds must be above 12 (try --max-rounds 18 --max-findings 20)`,
  );
  assert.equal(
    wouldStopMessage(RUN, "max findings reached (10)", standing({ roundsUsed: 5, limits: limits({ maxFindings: 10 }) })),
    `run ${RUN} reached its --max-findings cap of 10 with work still queued: raise --max-findings or pass --max-findings unlimited (try --max-findings 20)`,
  );
  // Nothing to raise: said so, and no session is started to find out.
  assert.match(wouldStopMessage(RUN, "converged: no new information in the last rounds", standing({ roundsUsed: 5 })), /^run .* converged .* no limit lifts that; start a new run to review the change again$/);
  assert.match(wouldStopMessage(RUN, "reviewer signaled completion", standing()), /has nothing a resume can continue: it stopped because reviewer signaled completion, and no limit lifts that$/);
});

test("formatTokens: the way an operator reads a spend, with ~ where it is an estimate", () => {
  assert.equal(formatTokens(85_000_000), "85.0M");
  assert.equal(formatTokens(430_000), "430.0K");
  assert.equal(formatTokens(912), "912");
  assert.equal(formatTokens(85_000_000, true), "~85.0M");
});

test("isFindLoopState: the parts the resume path reads are checked, and a queue place must point at a known candidate", () => {
  const loop = checkpoint().loop;
  assert.equal(isFindLoopState(loop), true);
  const candidate = {
    displayId: "F-101", title: "t", claim: "c", trigger: "g", category: "correctness", severity: "P1", anchors: [], evidence: [], round: 1,
    identity: { fingerprint: "a".repeat(64), featureKey: null, entityKey: null, category: "correctness", normalizedClaim: "c", normalizedTrigger: "g" },
  };
  assert.equal(isFindLoopState({ ...loop, known: [candidate], pending: [{ index: 0 }] }), true);
  assert.equal(isFindLoopState({ ...loop, known: [candidate], pending: [{ index: 1 }] }), false, "a place past the end of known");
  assert.equal(isFindLoopState({ ...loop, known: [candidate], pending: [{ index: 0.5 }] }), false, "a queue place is a whole number: the bound alone would not say so (dogfood F-298)");
  assert.equal(isFindLoopState({ ...loop, known: [{ ...candidate, identity: { ...candidate.identity, normalizedClaim: undefined } }] }), false, "a candidate dedup cannot read is not one the resume starts with (dogfood F-283)");
  assert.equal(isFindLoopState({ ...loop, changeCoverage: { paged: [], delivered: [["a\u00000", [0]]], deliveryOnly: [], reads: [] } }), false, "a delivered interval is a pair of bounds (dogfood F-283)");
  assert.equal(isFindLoopState({ ...loop, changeCoverage: { paged: [], delivered: [], deliveryOnly: [], reads: [["a", [{ start: 1, end: "9" }]]] } }), false, "a read window ends in a number or nothing (dogfood F-283)");
  assert.equal(isFindLoopState({ ...loop, known: [{ displayId: "F-101" }] }), false, "a candidate without an identity is not one dedup can read");
  assert.equal(isFindLoopState({ ...loop, review: { ...loop.review, focus: "x" } }), false);
  assert.equal(isFindLoopState({ ...loop, changeCoverage: { paged: "x", delivered: [], deliveryOnly: [], reads: [] } }), false, "the paged list is an array: the other three are all present, so this one clause decides (dogfood F-298)");
  assert.equal(isFindLoopState(null), false);
});

test("resolveResume: latest names a run that can be continued now — a live-looking one only with --resume-force", async () => {
  const seen = [];
  const memory = memoryWith();
  memory.checkpoints.latestResumableRunId = (...args) => { seen.push(args); return RUN; };
  await resolveResume(memory, request({ selector: "latest" }));
  const forced = await resolveResume(memory, request({ selector: "latest", force: true }));
  assert.deepEqual(seen[0], ["change", { liveSince: NOW - RESUME_HEARTBEAT_STALE_MS }], "a live-looking run is passed over");
  assert.deepEqual(seen[1], ["change", {}], "forced, it is taken");
  assert.equal(forced.run.id, RUN);
});

test("resolveResume: a run whose reviewer signaled completion has nothing to continue, and says so", async () => {
  const stored = checkpoint({ stoppedBecause: "reviewer signaled completion" });
  await assert.rejects(
    resolveResume(memoryWith({ stored, row: runRow({ status: "incomplete" }), resumable: false }), request()),
    /has nothing a resume can continue: its reviewer signaled completion, and what it left unfinished — verification errors or a failed slice — is not work a resume picks up; start a new run$/,
  );
  // A completed run still reads as complete, even though its reviewer was the one that signaled it.
  await assert.rejects(
    resolveResume(memoryWith({ stored, row: runRow({ status: "completed" }), resumable: false }), request()),
    /is complete: there is nothing to continue, and its findings stand as they are$/,
  );
});

test("resolveResume: an audit's given head must be its own snapshot commit, and one with nothing left says so", async () => {
  const stored = checkpoint({ mode: "audit", identity: identity({ mode: "audit", base: null }), limits: limits({ maxRounds: null }) });
  const row = runRow({ mode: "audit", base: null, status: "incomplete" });
  // Given and different: refused, naming both sides.
  await assert.rejects(
    resolveResume(memoryWith({ stored, row }), request({ mode: "audit", given: { head: BASE } })),
    /head differs from the run's: run .* audits commit [0-9a-f]{40}, the request names [0-9a-f]{40}/,
  );
  // Given and equal: accepted.
  assert.equal((await resolveResume(memoryWith({ stored, row }), request({ mode: "audit", given: { head: HEAD } }))).run.id, RUN);
  // An incomplete audit with no work unit left to run and no candidate waiting has nothing a resume continues.
  await assert.rejects(
    resolveResume(memoryWith({ stored, row, resumable: false }), request({ mode: "audit" })),
    /has nothing a resume can continue: no work unit is left to run and no candidate awaits verification — start a new audit$/,
  );
});

test("compareResumeIdentity: language packs are compared as a set — a manual reorder is the same identity (dogfood F-273)", () => {
  const typescript = { name: "typescript", version: "1.1.0", activation: "manual", title: "TypeScript", markerFiles: [], reviewerGuidance: "", verifierGuidance: "" };
  const golang = { name: "golang", version: "1.1.0", activation: "manual", title: "Go", markerFiles: [], reviewerGuidance: "", verifierGuidance: "" };
  // The same packs named in the other order: nothing differs.
  assert.deepEqual(compareResumeIdentity(identity({ plugins: [typescript, golang] }), identity({ plugins: [golang, typescript] })), { mismatches: [], buildChanged: null });
  // A pack actually missing is still refused, with the set difference named.
  const { mismatches } = compareResumeIdentity(identity({ plugins: [typescript, golang] }), identity({ plugins: [golang] }));
  assert.equal(mismatches.length, 1);
  assert.match(mismatches[0], /^language packs: the run started with \[typescript@1\.1\.0:manual, golang@1\.1\.0:manual\], this invocation resolves \[golang@1\.1\.0:manual\] — no longer active: typescript@1\.1\.0:manual$/);
});
