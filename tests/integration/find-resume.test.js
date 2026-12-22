import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTempGitRepo, readWholeDiff, submitVerdictWithEvidence } from "../fixtures/helpers.js";
import { createAppContext } from "../../dist/app/context.js";
import { findIssues } from "../../dist/core/supervisor.js";
import { ResumeRefusedError, RESUME_HEARTBEAT_STALE_MS } from "../../dist/core/resume.js";
import { resumeHint } from "../../dist/app/find.js";
import { onRunEvent } from "../../dist/observability/run-events.js";
import { resolveUserBackground } from "../../dist/core/user-background.js";

/**
 * `find --resume` (ADR 0029 Part I): a change review that stopped continues
 * under its own run id from the checkpoint it kept. The rounds and tokens
 * already spent count against the limits, pending candidates are verified
 * where they stood, a verified row is never rewritten, a run that cannot get
 * past what stopped it is refused before any session exists, and a process
 * that died is told from a live one by the heartbeat.
 */

/** What every scripted session reports: measured usage, so a sum across segments is exact. */
const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };

async function fixture(prefix = "pir-resume-") {
  const repo = createTempGitRepo(prefix);
  repo.write("src/counter.ts", "export const next = (n: number) => n + 1;\n");
  repo.commit("baseline");
  repo.write("src/counter.ts", "export const next = (n: number) => n + 2;\n");
  repo.commit("change");
  const dbPath = path.join(repo.dir, "memory.sqlite");
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath });
  return { repo, dbPath, ctx, cleanup() { try { ctx.memory.close(); } catch { /* already closed by the test */ } repo.cleanup(); } };
}

/**
 * A session factory over two scripts. `sessions` is every session the run
 * started, `prompts` every prompt by role — what tells a resumed segment
 * from the one it continued. A reviewer reads the diff before its script,
 * so no test here is about coverage — unless `readDiff` says otherwise.
 */
function factory(reviewer, verifier, readDiff = true) {
  const sessions = [];
  const prompts = [];
  return {
    sessions,
    prompts,
    async createSession(config) {
      sessions.push(config);
      return {
        async prompt(text) {
          const tools = (name) => {
            const found = config.tools.find((tool) => tool.name === name);
            assert.ok(found, `missing tool ${name}`);
            return found;
          };
          if (config.systemRole === "code reviewer" && readDiff) await readWholeDiff(tools);
          prompts.push({ role: config.systemRole, text });
          await (config.systemRole === "code reviewer" ? reviewer : verifier)(tools, text, config);
        },
        getLastAssistantText: () => "done",
        getLastAssistantError: () => undefined,
        getUsage: () => ({ ...USAGE }),
        dispose() {},
      };
    },
  };
}

/** A factory whose one job is to prove nothing was started. */
function idleFactory() {
  const refuse = async () => { assert.fail("no session may start"); };
  return factory(refuse, refuse);
}

async function record(tools, index, severity = "P1") {
  const result = await tools("record_candidate").execute({
    title: `Defect ${index}`, claim: `Independent failure ${index}`, trigger: `input path ${index}`,
    category: "correctness", severity,
    anchors: [{ path: "src/counter.ts", startLine: 1 }],
    evidence: [{ kind: "code", path: "src/counter.ts", startLine: 1, excerpt: "n + 2" }],
  });
  assert.ok(!result.text.startsWith("ERROR"), result.text);
}

async function finish(tools, nextFocus = []) {
  const result = await tools("finish_round").execute({ summary: "Inspected counter changes", nextFocus, needsMoreRounds: nextFocus.length > 0 });
  assert.ok(!result.text.startsWith("ERROR"), result.text);
}

const reject = async (tools) => {
  await submitVerdictWithEvidence(tools, { verdict: "rejected", rationale: "The caller rules this input out" }, "src/counter.ts");
};

const refused = (pattern) => (error) => error instanceof ResumeRefusedError && pattern.test(error.message);

test("resume: a run stopped by its round limit continues under its own id, and nothing is discovered or written twice", async () => {
  const f = await fixture();
  const first = factory(async (tools) => {
    for (let i = 0; i < 3; i++) await record(tools, i);
    await finish(tools, ["the counter's callers"]);
  }, reject);
  let verdicts = 0;
  const second = factory(async (tools) => { await finish(tools); }, async (tools) => {
    verdicts += 1;
    await submitVerdictWithEvidence(tools, { verdict: verdicts === 1 ? "confirmed" : "rejected", rationale: `Verifier ${verdicts} checked the arithmetic` }, "src/counter.ts");
  });
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    assert.equal(before.stoppedBecause, "max rounds reached (1)");
    assert.equal(before.incomplete, true);
    assert.equal(before.pendingCandidates, 2);
    assert.equal(before.resumed, false);
    assert.equal(before.limits.maxRounds, 1);
    assert.equal(before.usage.totalTokens, 2 * USAGE.totalTokens, "one reviewer and one verifier");
    const candidateRows = f.ctx.memory.findings.list({ status: "candidate" });
    assert.equal(candidateRows.length, 2);

    const after = await findIssues({ ...f.ctx, factory: second, options: { maxRounds: 3, maxVerificationsPerRound: 8, resume: { selector: before.runId } } });

    // The same run, going on where it stopped: round 2 verifies what was queued, round 3 is the discovery the reviewer asked for.
    assert.equal(after.runId, before.runId);
    assert.equal(after.resumed, true);
    assert.deepEqual(after.rounds.map((round) => round.round), [1, 2, 3]);
    assert.equal(after.stoppedBecause, "reviewer signaled completion");
    assert.equal(after.incomplete, false);
    assert.equal(after.limits.maxRounds, 3, "the raise is what the resumed segment ran under");
    assert.equal(second.sessions.length, 3, "two verifiers and one reviewer: nothing an earlier segment decided is asked again");
    assert.equal(verdicts, 2, "the pending candidates were verified, not discovered again");
    // Rounds and tokens are cumulative: the resumed segment's report is the whole run's.
    assert.equal(after.usage.totalTokens, 5 * USAGE.totalTokens);
    assert.equal(after.estimatedTokens, 5 * USAGE.totalTokens);
    assert.equal(after.rounds.length, 3);
    // The discovery round of the resumed segment carries the first segment's round over: its summary and its focus.
    const discovery = second.prompts.filter((prompt) => prompt.role === "code reviewer");
    assert.equal(discovery.length, 1);
    assert.match(discovery[0].text, /Inspected counter changes/);
    assert.match(discovery[0].text, /the counter's callers/);

    // The two pending candidates' rows became their verdicts' rows in place.
    const rows = f.ctx.memory.findings.list();
    assert.equal(rows.length, 3, "no finding of the resumed run was written twice");
    assert.equal(f.ctx.memory.findings.list({ status: "candidate" }).length, 0);
    for (const candidate of candidateRows) {
      const row = f.ctx.memory.findings.get(candidate.id);
      assert.ok(row, `row ${candidate.displayId} is the verdict's row`);
      assert.equal(row.displayId, candidate.displayId);
      assert.equal(row.status === "confirmed" || row.status === "rejected", true);
    }
    assert.deepEqual(after.findings.map((row) => row.id).sort(), rows.map((row) => row.id).sort(), "the report is every finding of the run");
    // One run row, with the whole run's verdict.
    const run = f.ctx.memory.findings.runById(after.runId);
    assert.equal(run.status, "completed");
    assert.equal(run.rounds, 3);
    assert.equal(run.candidates, 3);
    assert.equal(run.confirmed, 1);
    assert.equal(f.ctx.memory.store.get("SELECT COUNT(*) AS n FROM review_runs").n, 1, "one run, one row");
    // And its checkpoint records the segment that resumed it.
    const stored = f.ctx.memory.checkpoints.load(after.runId);
    assert.equal(stored.resumable, false, "nothing is left to continue");
    assert.equal(stored.round, 3);
    assert.equal(stored.checkpoint.startedAt, run.startedAt, "the run's first start, not the resume's");
    assert.equal(stored.checkpoint.resumes.length, 1);
    assert.equal(stored.checkpoint.resumes[0].fromStoppedBecause, "max rounds reached (1)");
    assert.equal(stored.checkpoint.resumes[0].limits.maxRounds, 3);
    assert.ok(stored.checkpoint.resumes[0].startedAt >= stored.checkpoint.startedAt);
    assert.equal(stored.checkpoint.loop.review.rounds.length, 3, "the rounds of both segments");
    assert.equal(stored.checkpoint.loop.known.length, 3, "dedup keeps every candidate an earlier segment collected");
  } finally { f.cleanup(); }
});

test("resume: a verified row stands as the user left it between two segments", async () => {
  const f = await fixture();
  let verdicts = 0;
  const first = factory(async (tools) => {
    await record(tools, 0);
    await record(tools, 1);
    await finish(tools, ["the counter's callers"]);
  }, async (tools) => {
    verdicts += 1;
    await submitVerdictWithEvidence(tools, { verdict: verdicts === 1 ? "confirmed" : "rejected", rationale: `Verifier ${verdicts} checked the arithmetic` }, "src/counter.ts");
  });
  const second = factory(async (tools) => { await finish(tools); }, reject);
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1 } });
    assert.equal(before.stoppedBecause, "max rounds reached (1)");
    assert.equal(before.incomplete, true, "the reviewer asked for another round");
    const confirmed = before.findings.find((row) => row.status === "confirmed");
    assert.ok(confirmed);
    // Between the two segments the user decides the confirmed finding is expected (`pir feedback F-N expected`); its row is the record of that.
    f.ctx.memory.findings.updateStatus(confirmed.id, "expected");
    const decided = f.ctx.memory.findings.get(confirmed.id);

    const after = await findIssues({ ...f.ctx, factory: second, options: { maxRounds: 2, resume: { selector: before.runId } } });

    assert.equal(after.incomplete, false);
    const row = f.ctx.memory.findings.get(confirmed.id);
    assert.equal(row.status, "expected");
    assert.equal(row.updatedAt, decided.updatedAt, "the resumed run did not so much as touch the row");
    assert.equal(after.findings.find((finding) => finding.id === confirmed.id).status, "expected", "and reports it as it stands");
    assert.equal(f.ctx.memory.findings.list().length, 2, "and wrote nothing beside it");
    // The report reads what its rows say (dogfood F-275): the verdict, the run's counts and the cap follow the user's decision, as a fresh run's would had its verifier matched it.
    assert.equal(before.runVerdict, "incorrect");
    assert.equal(after.runVerdict, "correct", "nothing confirmed stands");
    const runRow = f.ctx.memory.findings.runById(after.runId);
    assert.equal(runRow.confirmed, 0);
    assert.equal(runRow.rejected, 1);
    assert.equal(resumeHint(after), null);
  } finally { f.cleanup(); }
});

test("resume: a run that would stop where it stands is refused before any session, naming the limit to raise", async () => {
  const f = await fixture();
  const first = factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, reject);
  const idle = idleFactory();
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    assert.equal(before.stoppedBecause, "max rounds reached (1)");

    // Rounds: inherited or restated, the limit is still spent.
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { resume: { selector: before.runId } } }), refused(/has already run 1 round\(s\), and rounds are cumulative across a resume: --max-rounds must be above 1 \(try --max-rounds 3\)$/));
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 1, resume: { selector: before.runId } } }), refused(/--max-rounds must be above 1/));
    assert.equal(idle.sessions.length, 0);
    assert.equal(f.ctx.memory.findings.runById(before.runId).status, "incomplete", "a refused resume leaves the run exactly as it was");

    // A completed run has nothing to continue.
    const done = await findIssues({ ...f.ctx, factory: factory(async (tools) => { await finish(tools); }, reject) });
    assert.equal(done.incomplete, false);
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 9, resume: { selector: done.runId } } }), refused(/is complete: there is nothing to continue/));

    // A run whose reviewer signaled completion and left only a verifier error behind has nothing a resume can pick up either — and says so in its checkpoint, so `latest` passes it over.
    const errored = factory(async (tools) => { await record(tools, 0); await finish(tools); }, async (tools) => {
      await submitVerdictWithEvidence(tools, { verdict: "uncertain", rationale: "The provider cut the response short", uncertaintyReason: "provider-error" }, "src/counter.ts");
    });
    const broken = await findIssues({ ...f.ctx, factory: errored });
    assert.equal(broken.stoppedBecause, "reviewer signaled completion");
    assert.equal(broken.incomplete, true);
    assert.equal(f.ctx.memory.checkpoints.load(broken.runId).resumable, false, "nothing is queued and discovery is done: the preflight would stop it at once");
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 9, resume: { selector: broken.runId } } }), refused(/has nothing a resume can continue: its reviewer signaled completion, and what it left unfinished — verification errors or a failed slice — is not work a resume picks up; start a new run$/));
    assert.equal(idle.sessions.length, 0);
  } finally { f.cleanup(); }

  // Tokens: what was already spent is what the new ceiling has to clear.
  const g = await fixture();
  const spender = factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, reject);
  const idleToo = idleFactory();
  try {
    const before = await findIssues({ ...g.ctx, factory: spender, options: { maxRounds: 5, maxTokens: USAGE.totalTokens } });
    assert.match(before.stoppedBecause, /token budget exhausted \(12 tokens\)/);
    assert.equal(before.pendingCandidates, 1, "the ceiling refused the verifier");
    await assert.rejects(findIssues({ ...g.ctx, factory: idleToo, options: { maxRounds: 9, resume: { selector: before.runId } } }), refused(/has already spent 12 tokens, and tokens are cumulative across a resume: --max-tokens must be above that or unlimited \(try --max-tokens 18\)$/));
    await assert.rejects(findIssues({ ...g.ctx, factory: idleToo, options: { maxTokens: USAGE.totalTokens, resume: { selector: before.runId } } }), refused(/--max-tokens must be above that or unlimited/));
    assert.equal(idleToo.sessions.length, 0);

    // Raised: the run goes on, and the 12 tokens already spent are part of its account.
    const after = await findIssues({ ...g.ctx, factory: factory(async (tools) => { await finish(tools); }, reject), options: { maxRounds: 9, maxTokens: 100, resume: { selector: before.runId } } });
    assert.equal(after.runId, before.runId);
    assert.equal(after.incomplete, false);
    assert.equal(after.estimatedTokens, 3 * USAGE.totalTokens, "the spent tokens, the queued candidate's verifier, and the discovery round");
    assert.equal(after.limits.maxTokens, 100);
    assert.equal(after.limits.maxRounds, 9);
    // `latest` names the most recent run that stopped with work left — not this one, now that it is complete.
    assert.equal(g.ctx.memory.checkpoints.latestResumableRunId("change"), null);
    const stoppedAgain = await findIssues({ ...g.ctx, factory: spender, options: { maxRounds: 1, maxTokens: USAGE.totalTokens } });
    const byLatest = await findIssues({ ...g.ctx, factory: factory(async (tools) => { await finish(tools); }, reject), options: { maxRounds: 3, maxTokens: 100, resume: { selector: "latest" } } });
    assert.equal(byLatest.runId, stoppedAgain.runId);
    await assert.rejects(findIssues({ ...g.ctx, factory: idleToo, options: { resume: { selector: "not-a-run" } } }), refused(/unknown run: not-a-run is not a run of this project/));
  } finally { g.cleanup(); }
});

test("resume: a run stopped by its reviewer's completion with diff still unread is resumable — its resume delivers the coverage pass the ceiling refused (dogfood F-276)", async () => {
  const f = await fixture();
  // The first segment's reviewer reads none of the diff and asks for no more rounds; its verifier errors; the token ceiling then refuses the coverage pass.
  const first = factory(async (tools) => { await record(tools, 0); await finish(tools); }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "uncertain", rationale: "The provider cut the response short", uncertaintyReason: "provider-error" }, "src/counter.ts");
  }, false);
  const idle = idleFactory();
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxTokens: 20 } });
    assert.equal(before.stoppedBecause, "reviewer signaled completion", "completion outranks the ceiling as the loop's reason");
    assert.equal(before.incomplete, true, "the verifier error");
    assert.equal(before.resumable, true, "diff no session has read is work a resume picks up");
    assert.equal(f.ctx.memory.checkpoints.load(before.runId).resumable, true);
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("change"), before.runId);
    // The command the result prints names the ceiling, though the stop reason does not.
    assert.equal(resumeHint(before), `pir find --resume ${before.runId} --max-tokens 36`);
    // Under the spent ceiling the preflight refuses, and says what moves it.
    await assert.rejects(
      findIssues({ ...f.ctx, factory: idle, options: { resume: { selector: before.runId } } }),
      refused(/stopped because reviewer signaled completion with its token ceiling spent and diff still unread: the coverage pass a resume would run needs --max-tokens above 24 tokens or unlimited \(try --max-tokens 36\)$/),
    );
    assert.equal(idle.sessions.length, 0);
    // Raised: the resumed segment's one round is the coverage pass — its reviewer reads the delivered region at head, finds nothing; with the diff read, nothing is left to continue.
    const second = factory(async (tools) => {
      await tools("read_code").execute({ path: "src/counter.ts", revision: "head" });
      await finish(tools);
    }, reject);
    const after = await findIssues({ ...f.ctx, factory: second, options: { maxTokens: 100, resume: { selector: before.runId } } });
    assert.equal(after.runId, before.runId);
    assert.equal(after.resumed, true);
    assert.equal(second.sessions.length, 1, "one reviewer session: the coverage pass");
    assert.equal(after.rounds.filter((round) => round.coveragePass).length, 1);
    assert.equal(after.incomplete, true, "the verifier error is still the run's");
    assert.equal(after.resumable, false, "nothing is left: the queue is empty, the reviewer is done and the diff is read");
    assert.equal(resumeHint(after), null);
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxTokens: 500, resume: { selector: before.runId } } }), refused(/has nothing a resume can continue: its reviewer signaled completion, and what it left unfinished/));
  } finally { f.cleanup(); }
});

test("resume: the run's inputs are the run's own — another range, model, pack set or background is refused before any session", async () => {
  const f = await fixture();
  const background = resolveUserBackground({ text: "This change is one step of the billing rollout.", cwd: f.repo.dir });
  const otherBackground = resolveUserBackground({ text: "This change is one step of the search rollout.", cwd: f.repo.dir });
  const first = factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, reject);
  const idle = idleFactory();
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1, pluginMode: "off", background } });
    const { runId } = before;
    const later = f.repo.commit("later");
    // The same resume, each time with one input changed.
    const changed = (option) => findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 3, pluginMode: "off", background, resume: { selector: runId }, ...option } });
    await assert.rejects(changed({ model: "other/model" }), refused(/model differs from the run's: run .* ran with .*the request asks for other\/model/));
    await assert.rejects(changed({ verifierModel: "other/verifier" }), refused(/verifierModel differs from the run's/));
    await assert.rejects(changed({ head: later }), refused(new RegExp(`head differs from the run's: run ${runId} reviews head ${before.head}, the request names ${later}`)));
    await assert.rejects(changed({ base: later }), refused(/base differs from the run's/));
    await assert.rejects(changed({ pluginMode: "manual", manualPlugins: ["typescript"] }), refused(/language packs: the run started with \[\], this invocation resolves \[typescript@[^\]]+\] — newly active: /));
    await assert.rejects(changed({ background: undefined }), refused(/user background: the run started with one \(sha256 [0-9a-f]{12}\) — pass the same text with --background or --background-file to resume\. A resumed run keeps the inputs it started with; start a new run to review with these$/));
    await assert.rejects(changed({ background: otherBackground }), refused(/user background: the run started with sha256 [0-9a-f]{12}, this invocation passes [0-9a-f]{12} — pass the text the run started with\. A resumed run keeps the inputs it started with; start a new run to review with these$/));
    await assert.rejects(changed({ background: undefined, pluginMode: "manual", manualPlugins: ["typescript"] }), refused(/cannot continue under these inputs — language packs: .*; user background: .*\. A resumed run keeps the inputs it started with; start a new run to review with these$/), "every difference is named, and the whole is refused");
    assert.equal(idle.sessions.length, 0);
    assert.equal(f.ctx.memory.findings.runById(runId).status, "incomplete");

    // Given and the run's own, the flags are accepted — the range by name, the model as it ran.
    const same = factory(async (tools) => { await finish(tools); }, reject);
    const after = await findIssues({ ...f.ctx, factory: same, options: { maxRounds: 3, base: "main~2", head: "main~1", pluginMode: "off", background, resume: { selector: runId } } });
    assert.equal(after.runId, runId);
    assert.equal(after.incomplete, false);
  } finally { f.cleanup(); }
});

test("resume: a process that died mid-round is told from a live one by the heartbeat, and the run continues from its last round boundary", async () => {
  // The fixture and the second context are cleaned up from the first await on, whether an early assertion fails or not (dogfood F-391).
  const f = await fixture();
  let again = null;
  try {
    let round = 0;
    const dying = factory(async (tools) => {
      round += 1;
      if (round === 1) {
        await record(tools, 0);
        await finish(tools, ["the counter's callers"]);
        return;
      }
      // Round 2's reviewer: the process dies here. Closing the database is the nearest an in-process test comes to a crash — nothing after this lands, not the round and not the run's end.
      f.ctx.memory.close();
      throw new Error("process died");
    }, reject);
    await assert.rejects(findIssues({ ...f.ctx, factory: dying, options: { maxRounds: 4 } }));
    assert.equal(round, 2);

    // A new process opens the same project memory.
    again = await createAppContext(f.repo.dir, { noSyncIndex: true, dbPath: f.dbPath });
    const runId = again.memory.findings.latestRun("change").id;
    assert.equal(again.memory.findings.runById(runId).status, "running", "the row never learned that its process was gone");
    const stored = again.memory.checkpoints.load(runId);
    assert.equal(stored.round, 1, "the last round boundary is all that survived");
    assert.equal(stored.checkpoint.stoppedBecause, null);
    assert.equal(stored.resumable, true);
    assert.equal(stored.checkpoint.loop.verified.length, 1, "round 1's verdict is in it");

    // Its heartbeat is minutes old at most — as a process killed a moment ago leaves it — so it looks live.
    const idle = idleFactory();
    again.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now(), runId);
    await assert.rejects(findIssues({ ...again, factory: idle, options: { maxRounds: 4, resume: { selector: runId } } }), refused(/looks live — its heartbeat is \d+s old\. Two processes cannot continue one run; .* pass --resume-force$/));
    assert.equal(idle.sessions.length, 0);

    // Stale: dead. The run goes on from the boundary, and round 1's work is still the run's.
    again.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);
    const revived = factory(async (tools) => { await finish(tools); }, reject);
    const after = await findIssues({ ...again, factory: revived, options: { maxRounds: 4, resume: { selector: runId } } });
    assert.equal(after.runId, runId);
    assert.equal(after.resumed, true);
    assert.deepEqual(after.rounds.map((round) => round.round), [1, 2], "the round that died is the one that ran again");
    assert.equal(after.incomplete, false);
    assert.equal(after.findings.length, 1);
    assert.equal(after.findings[0].status, "rejected");
    assert.equal(after.estimatedTokens, 3 * USAGE.totalTokens, "the two sessions the boundary recorded, and the one session after it");
    assert.equal(again.memory.findings.runById(runId).status, "completed");
  } finally {
    try { again?.memory.close(); } catch { /* already closed by the test */ }
    f.cleanup();
  }

  // A heartbeat still fresh although its process is known to be gone: --resume-force continues the run, and nothing else about the resume changes.
  const g = await fixture();
  const first = factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, reject);
  try {
    const before = await findIssues({ ...g.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    g.ctx.memory.store.run("UPDATE review_runs SET status = 'running', finished_at = NULL, updated_at = ? WHERE id = ?", Date.now(), before.runId);
    const idle = idleFactory();
    await assert.rejects(findIssues({ ...g.ctx, factory: idle, options: { maxRounds: 3, resume: { selector: before.runId } } }), refused(/looks live/));
    const forced = await findIssues({ ...g.ctx, factory: factory(async (tools) => { await finish(tools); }, reject), options: { maxRounds: 3, resume: { selector: before.runId, force: true } } });
    assert.equal(forced.runId, before.runId);
    assert.equal(forced.incomplete, false);
    // Force skips the liveness check alone: a run with nothing to continue is still refused.
    await assert.rejects(findIssues({ ...g.ctx, factory: idle, options: { maxRounds: 3, resume: { selector: before.runId, force: true } } }), refused(/is complete: there is nothing to continue/));
  } finally { g.cleanup(); }
});

test("resume latest: a run still being executed, and one whose reviewer signaled completion, are passed over", async () => {
  const f = await fixture();
  const stopper = () => factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, reject);
  const finisher = () => factory(async (tools) => { await finish(tools); }, reject);
  const idle = idleFactory();
  try {
    const older = await findIssues({ ...f.ctx, factory: stopper(), options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    const live = await findIssues({ ...f.ctx, factory: stopper(), options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    const setStartedAt = (runId, at) => f.ctx.memory.store.run("UPDATE review_runs SET started_at = ? WHERE id = ?", at, runId);
    setStartedAt(older.runId, Date.now() - 20_000);
    setStartedAt(live.runId, Date.now() - 10_000);

    // The newer run is still executing: a `running` row whose heartbeat is fresh.
    f.ctx.memory.store.run("UPDATE review_runs SET status = 'running', finished_at = NULL, updated_at = ? WHERE id = ?", Date.now(), live.runId);
    // `latest` names what can be continued now: the live run has not stopped, so the older stopped run is it.
    const resumed = await findIssues({ ...f.ctx, factory: finisher(), options: { maxRounds: 2, resume: { selector: "latest" } } });
    assert.equal(resumed.runId, older.runId, "the run still executing is passed over");
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.incomplete, false);

    // Now only the live-looking run is resumable, and `latest` alone will not take it — it has not stopped.
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 3, resume: { selector: "latest" } } }), refused(/no change review can be resumed in this project/));
    // `--resume-force` takes the run that looks live, and nothing else about the continue changes.
    const forced = await findIssues({ ...f.ctx, factory: finisher(), options: { maxRounds: 3, resume: { selector: "latest", force: true } } });
    assert.equal(forced.runId, live.runId);
    assert.equal(forced.incomplete, false);
    assert.equal(idle.sessions.length, 0);

    // A newer run whose reviewer signaled completion (with a verifier error) has nothing to continue: `latest` passes it over too.
    const errored = factory(async (tools) => { await record(tools, 0); await finish(tools); }, async (tools) => {
      await submitVerdictWithEvidence(tools, { verdict: "uncertain", rationale: "The provider cut the response short", uncertaintyReason: "provider-error" }, "src/counter.ts");
    });
    const broken = await findIssues({ ...f.ctx, factory: errored });
    assert.equal(broken.incomplete, true);
    setStartedAt(broken.runId, Date.now());
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 3, resume: { selector: "latest" } } }), refused(/no change review can be resumed in this project/));
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 3, resume: { selector: broken.runId } } }), refused(/its reviewer signaled completion, and what it left unfinished/));
    assert.equal(idle.sessions.length, 0);
  } finally { f.cleanup(); }
});

test("resume: a process that died during round 1 continues from the checkpoint written before it (dogfood F-266)", async () => {
  // The fixture and the second context are cleaned up from the first await on, as the mid-round test's are (dogfood F-446).
  const f = await fixture();
  let first = true;
  const dying = factory(async (tools) => {
    if (first) {
      first = false;
      // Round 1's reviewer: the process dies inside the first round, before any round boundary.
      f.ctx.memory.close();
      throw new Error("process died");
    }
    await finish(tools);
  }, reject);
  let again = null;
  try {
    await assert.rejects(findIssues({ ...f.ctx, factory: dying, options: { maxRounds: 3 } }));
    again = await createAppContext(f.repo.dir, { noSyncIndex: true, dbPath: f.dbPath });
    const runId = again.memory.findings.latestRun("change").id;
    const stored = again.memory.checkpoints.load(runId);
    assert.ok(stored, "a checkpoint exists although no round finished");
    assert.equal(stored.round, 0);
    assert.equal(stored.resumable, true);
    assert.equal(stored.checkpoint.stoppedBecause, null);
    again.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);
    const after = await findIssues({ ...again, factory: factory(async (tools) => { await finish(tools); }, reject), options: { maxRounds: 3, resume: { selector: runId } } });
    assert.equal(after.runId, runId);
    assert.equal(after.resumed, true);
    assert.deepEqual(after.rounds.map((round) => round.round), [1], "round 1 ran again, from the start");
    assert.equal(after.incomplete, false);
  } finally {
    try { again?.memory.close(); } catch { /* already closed by the test */ }
    f.cleanup();
  }
});

test("resume: a queued candidate the user decided between two segments is not verified again, and the report does not count it (dogfood F-288)", async () => {
  const f = await fixture();
  let verdicts = 0;
  const first = factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, async (tools) => {
    verdicts += 1;
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  const second = factory(async (tools) => { await finish(tools); }, async (tools) => {
    verdicts += 1;
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    // The token ceiling lets round 1's reviewer run and refuses the verifier: the candidate stays queued, its row written as a candidate.
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxTokens: USAGE.totalTokens } });
    assert.equal(before.stoppedBecause, "token budget exhausted (12 tokens)");
    assert.equal(before.pendingCandidates, 1);
    const queued = f.ctx.memory.findings.list({ status: "candidate" })[0];
    assert.ok(queued, "the queued candidate's row is written as a candidate");
    // Between the segments the user decides the queued candidate is expected (`pir feedback F-N expected`); its row is the record of that.
    f.ctx.memory.findings.updateStatus(queued.id, "expected");
    const decided = f.ctx.memory.findings.get(queued.id);

    const after = await findIssues({ ...f.ctx, factory: second, options: { maxTokens: 100, resume: { selector: before.runId } } });

    assert.equal(after.resumed, true);
    assert.equal(verdicts, 0, "no verifier was asked about a candidate the user already decided");
    assert.equal(f.ctx.memory.findings.get(queued.id).status, "expected");
    assert.equal(f.ctx.memory.findings.get(queued.id).updatedAt, decided.updatedAt, "the resumed run did not so much as touch the row");
    assert.equal(after.findings.some((finding) => finding.id === queued.id), false, "the report lists neither a verified finding nor a pending candidate for it");
    assert.equal(after.pendingCandidates, 0);
    assert.equal(f.ctx.memory.findings.list().length, 1, "and wrote nothing beside it");
    assert.equal(after.runVerdict, "correct", "the run's verdict reads what its rows show: nothing confirmed, nothing queued");
    assert.equal(after.incomplete, false);
  } finally { f.cleanup(); }
});

test("resume: a queued candidate the user decided against keeps its id in the transcript of the segment that recorded it — the resumed segment's remap over the same round does not drop it (dogfood F-322)", async () => {
  const f = await fixture();
  // Round 1 records two candidates and asks for another round: one verification a round confirms the first, and the round limit stops the run with the second queued.
  const first = factory(async (tools) => { await record(tools, 0); await record(tools, 1); await finish(tools, ["the counter's callers"]); }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  const second = factory(async (tools) => { await finish(tools); }, reject);
  // A transcript's id map is kept only when transcripts are — whatever the shell that runs the tests says.
  const savedTranscripts = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    assert.equal(before.stoppedBecause, "max rounds reached (1)");
    assert.equal(before.findings.length, 1, "one candidate verified");
    const confirmedId = before.findings[0].displayId;
    assert.equal(before.pendingCandidates, 1);
    const queued = f.ctx.memory.findings.list({ status: "candidate" })[0];
    assert.ok(queued, "the other is queued, its row written as a candidate");
    const roundOneRef = (runId) => f.ctx.memory.checkpoints.load(runId).checkpoint.sessions.find((session) => session.sessionKind === "reviewer" && session.round === 1);
    const mappedTo = (runId) => (roundOneRef(runId)?.findingIdMap ?? []).map((entry) => entry.to);
    assert.ok(roundOneRef(before.runId), "the round's reviewer session is among the run's");
    assert.deepEqual(new Set(mappedTo(before.runId)), new Set([confirmedId, queued.displayId]), "and its transcript maps an id to each candidate it recorded");
    // Between the segments the user decides the queued candidate is expected (`pir feedback F-N expected`); its row is the record of that.
    f.ctx.memory.findings.updateStatus(queued.id, "expected");

    const after = await findIssues({ ...f.ctx, factory: second, options: { maxRounds: 2, resume: { selector: before.runId } } });
    assert.equal(after.resumed, true);
    assert.equal(after.findings.some((finding) => finding.id === queued.id), false, "the report leaves the decided candidate out");
    // The resumed segment writes the run down again, and remaps the round's transcript over the findings it still reports — the confirmed one. The session's map keeps the decided candidate's id.
    assert.deepEqual(new Set(mappedTo(after.runId)), new Set([confirmedId, queued.displayId]), `the first segment's transcript still maps an id to ${queued.displayId}`);
  } finally {
    if (savedTranscripts === undefined) delete process.env.PIR_TRANSCRIPTS; else process.env.PIR_TRANSCRIPTS = savedTranscripts;
    f.cleanup();
  }
});

test("resume: a candidate the user decided against keeps its id through a second resume too — the decided travel in the checkpoint, or the segment after the one that dropped them remaps the old transcripts without them (dogfood F-469)", async () => {
  const f = await fixture();
  // As the F-322 test's run, and then a third segment: the second asks for another round and stops at its cap again.
  const confirmFirst = async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  };
  const first = factory(async (tools) => { await record(tools, 0); await record(tools, 1); await finish(tools, ["the counter's callers"]); }, confirmFirst);
  const second = factory(async (tools) => { await finish(tools, ["the counter's callers"]); }, reject);
  const third = factory(async (tools) => { await finish(tools); }, reject);
  const savedTranscripts = process.env.PIR_TRANSCRIPTS;
  process.env.PIR_TRANSCRIPTS = "1";
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    const confirmedId = before.findings[0].displayId;
    const queued = f.ctx.memory.findings.list({ status: "candidate" })[0];
    f.ctx.memory.findings.updateStatus(queued.id, "expected");
    // The checkpoint keeps the candidate under its runtime id, the collector's; the row has the report's.
    const carriedState = f.ctx.memory.checkpoints.load(before.runId).checkpoint.loop;
    const queuedPlace = carriedState.pending.find((ref) => ref.rowId === queued.id);
    const runtimeId = queuedPlace ? carriedState.known[queuedPlace.index]?.displayId : undefined;
    assert.ok(runtimeId, "the queued candidate is in the checkpoint, with its row");
    const mappedTo = (runId) => (f.ctx.memory.checkpoints.load(runId).checkpoint.sessions.find((session) => session.sessionKind === "reviewer" && session.round === 1)?.findingIdMap ?? []).map((entry) => entry.to);

    const middle = await findIssues({ ...f.ctx, factory: second, options: { maxRounds: 2, resume: { selector: before.runId } } });
    assert.equal(middle.resumed, true);
    assert.equal(middle.stoppedBecause, "max rounds reached (2)", "the second segment stops at its cap, with discovery still open");
    assert.equal(middle.incomplete, true);
    // The queue it hands on has no place for the decided candidate; the checkpoint keeps it beside the queue.
    const carried = f.ctx.memory.checkpoints.load(before.runId).checkpoint.loop.decided ?? [];
    assert.deepEqual(carried.map((candidate) => candidate.displayId), [runtimeId]);

    const after = await findIssues({ ...f.ctx, factory: third, options: { maxRounds: 3, resume: { selector: before.runId } } });
    assert.equal(after.resumed, true);
    assert.equal(after.incomplete, false);
    assert.equal(after.findings.some((finding) => finding.id === queued.id), false, "the report still leaves the decided candidate out");
    assert.deepEqual(new Set(mappedTo(after.runId)), new Set([confirmedId, queued.displayId]), `the first segment's transcript still maps an id to ${queued.displayId} once a third segment has written the run down`);
  } finally {
    if (savedTranscripts === undefined) delete process.env.PIR_TRANSCRIPTS; else process.env.PIR_TRANSCRIPTS = savedTranscripts;
    f.cleanup();
  }
});

test("resume: a queued candidate the user confirmed between two segments is the report's as confirmed, and is not verified again (dogfood F-314)", async () => {
  const f = await fixture();
  let verdicts = 0;
  const first = factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, async (tools) => {
    verdicts += 1;
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  const second = factory(async (tools) => { await finish(tools); }, reject);
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxTokens: USAGE.totalTokens } });
    assert.equal(before.stoppedBecause, "token budget exhausted (12 tokens)");
    assert.equal(before.pendingCandidates, 1);
    const queued = f.ctx.memory.findings.list({ status: "candidate" })[0];
    assert.ok(queued, "the queued candidate's row is written as a candidate");
    // Between the segments the user confirms the queued candidate (`pir feedback F-N confirmed`): its row is the record of that.
    f.ctx.memory.findings.updateStatus(queued.id, "confirmed");
    const decided = f.ctx.memory.findings.get(queued.id);

    const after = await findIssues({ ...f.ctx, factory: second, options: { maxTokens: 100, resume: { selector: before.runId } } });

    assert.equal(after.resumed, true);
    assert.equal(verdicts, 0, "no verifier was asked about a candidate the user already decided");
    assert.equal(f.ctx.memory.findings.get(queued.id).status, "confirmed");
    assert.equal(f.ctx.memory.findings.get(queued.id).updatedAt, decided.updatedAt, "the resumed run did not so much as touch the row");
    assert.deepEqual(after.findings.map((finding) => [finding.id, finding.status]), [[queued.id, "confirmed"]], "the report lists it as the confirmed finding the user made of it");
    assert.deepEqual(after.pendingFindings, []);
    assert.equal(after.pendingCandidates, 0);
    assert.equal(f.ctx.memory.findings.list().length, 1, "and wrote nothing beside it");
    assert.equal(after.runVerdict, "incorrect", "the verdict the same finding confirmed by a verifier would have given");
    assert.equal(f.ctx.memory.findings.runById(before.runId)?.confirmed, 1, "and the run row's count");
    assert.equal(after.incomplete, false);
  } finally { f.cleanup(); }
});

test("resume: a run that failed with nothing left to pick up is written not resumable, so latest passes it over (dogfood F-289)", async () => {
  const f = await fixture();
  const older = factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, reject);
  const idle = idleFactory();
  try {
    // An older run that can be continued: stopped by its round limit with a candidate queued.
    const stopped = await findIssues({ ...f.ctx, factory: older, options: { maxRounds: 1 } });
    assert.equal(f.ctx.memory.checkpoints.load(stopped.runId).resumable, true);

    // A newer run fails inside the coverage pass that was the only work it had left: its reviewer reads nothing of the diff, asks for no more rounds and records nothing; the pass's session then dies on every attempt (a session is retried once, ADR 0028), and the hunks the pass delivered count as read.
    let reviewerRuns = 0;
    const failing = factory(async (tools) => {
      reviewerRuns += 1;
      if (reviewerRuns >= 2) throw new Error("session crashed in the coverage pass");
      await finish(tools);
    }, reject, false);
    await assert.rejects(findIssues({ ...f.ctx, factory: failing, options: { maxRounds: 5 } }));
    const failed = f.ctx.memory.findings.latestRun("change");
    assert.equal(failed.status, "failed");
    const stored = f.ctx.memory.checkpoints.load(failed.id);
    assert.equal(stored.resumable, false, "nothing is queued, discovery is done and the diff is read: a resume would stop at once");
    assert.ok(reviewerRuns >= 2, "round 1, then the coverage pass on each of its attempts");

    // `latest` names the run that can be continued, not the newer one that cannot.
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("change"), stopped.runId);
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { resume: { selector: failed.id } } }), refused(/failed with nothing a resume can continue: its reviewer had signaled completion, no candidate is queued and the diff is read — start a new run$/));
    const continued = await findIssues({ ...f.ctx, factory: factory(async (tools) => { await finish(tools); }, reject), options: { maxRounds: 3, resume: { selector: "latest" } } });
    assert.equal(continued.runId, stopped.runId);
  } finally { f.cleanup(); }
});

test("resume: a run that failed inside a round is resumed at that round, which it runs again under its own number — the round that failed is not one the run ran (dogfood F-331)", async () => {
  const f = await fixture();
  let reviewerRuns = 0;
  const failing = factory(async (tools) => {
    reviewerRuns += 1;
    // Round 2's reviewer dies: the round has begun and left no record.
    if (reviewerRuns === 2) throw new Error("session crashed in round 2");
    await record(tools, 0);
    await finish(tools, ["the counter's callers"]);
  }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    await assert.rejects(findIssues({ ...f.ctx, factory: failing, options: { maxRounds: 2 } }), /session crashed in round 2/);
    const failed = f.ctx.memory.findings.latestRun("change");
    assert.equal(failed.status, "failed");
    const stored = f.ctx.memory.checkpoints.load(failed.id);
    assert.equal(stored.resumable, true, "discovery is still open: a resume picks the run up");
    assert.equal(stored.checkpoint.round, 1, "the checkpoint counts the rounds that completed, as the one at a round boundary does");

    // The run's own limit lets round 2 run again: nothing is raised, and the preflight does not refuse it as a spent round.
    const again = factory(async (tools) => { await finish(tools); }, reject);
    const after = await findIssues({ ...f.ctx, factory: again, options: { maxRounds: 2, resume: { selector: failed.id } } });
    assert.equal(after.resumed, true);
    assert.deepEqual(after.rounds.map((round) => round.round), [1, 2], "round 2 is the resumed segment's own round, not a round skipped past");
    assert.equal(after.incomplete, false);
    assert.equal(f.ctx.memory.findings.runById(failed.id).rounds, 2);
  } finally { f.cleanup(); }
});

test("resume: a checkpoint a build before the failed-round fix wrote counts the round that failed — the resume reads the rounds that completed and runs that round again (dogfood F-383)", async () => {
  const f = await fixture();
  let reviewerRuns = 0;
  const failing = factory(async (tools) => {
    reviewerRuns += 1;
    if (reviewerRuns === 2) throw new Error("session crashed in round 2");
    await record(tools, 0);
    await finish(tools, ["the counter's callers"]);
  }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    await assert.rejects(findIssues({ ...f.ctx, factory: failing, options: { maxRounds: 2 } }), /session crashed in round 2/);
    const failed = f.ctx.memory.findings.latestRun("change");
    // What an earlier build's failure path wrote: the round it failed in counted, with the one record that completed.
    const stored = f.ctx.memory.checkpoints.load(failed.id);
    const old = { ...stored.checkpoint, round: 2, loop: { ...stored.checkpoint.loop, review: { ...stored.checkpoint.loop.review, round: 2 } } };
    f.ctx.memory.checkpoints.save(failed.id, old, true);
    assert.equal(f.ctx.memory.checkpoints.load(failed.id).round, 2);

    // The run's own limit is two: read as two rounds run, the resume would be refused for having nothing left to raise past.
    const after = await findIssues({ ...f.ctx, factory: factory(async (tools) => { await finish(tools); }, reject), options: { maxRounds: 2, resume: { selector: failed.id } } });
    assert.equal(after.resumed, true);
    assert.deepEqual(after.rounds.map((round) => round.round), [1, 2], "round 2 ran again under its own number");
    assert.equal(after.incomplete, false);
    assert.equal(f.ctx.memory.findings.runById(failed.id).rounds, 2);
  } finally { f.cleanup(); }
});

test("resume: a process that died after its last round boundary, before it wrote the run down, has the run written down by the resume — no session, no refusal (dogfood F-343)", async () => {
  const f = await fixture();
  const completing = factory(async (tools) => { await record(tools, 0); await finish(tools); }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    // Round 1 completes the review and its boundary checkpoint is written; the process then dies inside the terminal transaction, before a finding row or the run's final status is.
    const memory = f.ctx.memory;
    const finishRun = memory.findings.finishRun.bind(memory.findings);
    memory.findings.finishRun = () => { throw new Error("process died before writing the run down"); };
    await assert.rejects(findIssues({ ...f.ctx, factory: completing, options: { maxRounds: 3 } }), /process died before writing the run down/);
    memory.findings.finishRun = finishRun;
    const runId = memory.findings.latestRun("change").id;
    assert.equal(memory.findings.runById(runId).status, "running", "the row never learned the run was over");
    assert.equal(memory.findings.list().length, 0, "and the verified finding exists nowhere but in the checkpoint");
    const stored = memory.checkpoints.load(runId);
    assert.equal(stored.resumable, true, "the round boundary's checkpoint says the run may be continued");
    assert.equal(stored.checkpoint.stoppedBecause, null);
    memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);

    // The resume finds a review its reviewer completed, with nothing queued and the diff read — on a row still running, that is the crash, and the run is written down rather than refused.
    const after = await findIssues({ ...f.ctx, factory: idleFactory(), options: { maxRounds: 3, resume: { selector: runId } } });
    assert.equal(after.resumed, true);
    assert.equal(after.incomplete, false);
    assert.deepEqual(after.findings.map((finding) => finding.status), ["confirmed"], "the finding verified before the crash is written now");
    assert.equal(after.runVerdict, "incorrect");
    assert.equal(memory.findings.runById(runId).status, "completed");
    assert.equal(memory.checkpoints.load(runId).resumable, false, "written down, the run is a complete one: nothing is left to continue");
  } finally { f.cleanup(); }
});

test("resume: of two resumes that read a stopped run before either took it, the one that arrives after the other has written the run down is refused — no finding is written twice (dogfood F-425)", async () => {
  const f = await fixture();
  const completing = factory(async (tools) => { await record(tools, 0); await finish(tools); }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    // The state the test above leaves: the round boundary's checkpoint written, the row still running, the finding nowhere but in the checkpoint.
    const memory = f.ctx.memory;
    const finishRun = memory.findings.finishRun.bind(memory.findings);
    memory.findings.finishRun = () => { throw new Error("process died before writing the run down"); };
    await assert.rejects(findIssues({ ...f.ctx, factory: completing, options: { maxRounds: 3 } }), /process died before writing the run down/);
    memory.findings.finishRun = finishRun;
    const runId = memory.findings.latestRun("change").id;
    memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);

    // A resume that read the run first, standing between its read and its reopen. In that window another process ran a whole segment and wrote the run down — its checkpoint, then its row — the order two processes produce (the reopen is synchronous, so the window is entered here rather than by a second process).
    const reopen = memory.findings.reopenRun.bind(memory.findings);
    let overtaken = false;
    memory.findings.reopenRun = (...args) => {
      if (overtaken) return reopen(...args);
      overtaken = true;
      const current = memory.checkpoints.load(runId);
      memory.checkpoints.save(runId, { ...current.checkpoint, resumes: [...(current.checkpoint.resumes ?? []), { segment: 1 }] }, false);
      memory.findings.finishRun(runId, { rounds: 1, candidates: 1, confirmed: 1, rejected: 0, uncertain: 0, status: "completed" });
      return reopen(...args);
    };
    // The row is `completed` now — a status the liveness test never refuses — and the checkpoint is the other process's.
    await assert.rejects(
      findIssues({ ...f.ctx, factory: idleFactory(), options: { maxRounds: 3, resume: { selector: runId } } }),
      refused(/was written down since it was read — another process continued it/),
    );
    assert.equal(memory.findings.list().length, 0, "the late resume wrote no finding row over the other's run");
    assert.equal(memory.findings.runById(runId).status, "completed");
  } finally { f.cleanup(); }
});

test("resume: a priority the user moved between the segments is the resumed verdict's too (dogfood F-349)", async () => {
  const f = await fixture();
  const first = factory(async (tools) => { await record(tools, 0, "P2"); await finish(tools, ["the counter's callers"]); }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    // Round 1 confirms a P2 and asks for another round; the round limit stops the run there.
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1 } });
    assert.equal(before.stoppedBecause, "max rounds reached (1)");
    assert.equal(before.runVerdict, "correct-with-findings", "a confirmed P2 is no incorrect review");
    const row = f.ctx.memory.findings.list()[0];
    assert.equal(row.severity, "P2");
    // Between the segments the user raises it: `pir feedback F-N priority P0`.
    f.ctx.memory.findings.updateSeverity(row.id, "P0");

    const after = await findIssues({ ...f.ctx, factory: factory(async (tools) => { await finish(tools); }, reject), options: { maxRounds: 3, resume: { selector: before.runId } } });

    assert.equal(after.runVerdict, "incorrect", "the verdict reads the priority the row carries now, as the report's findings do");
  } finally { f.cleanup(); }
});

test("resume: a priority the user moved on a candidate still queued is the one its verdict carries — the run's verdict and the row agree (dogfood F-365)", async () => {
  const f = await fixture();
  const first = factory(async (tools) => { for (let i = 0; i < 3; i++) await record(tools, i, "P2"); await finish(tools, ["the counter's callers"]); }, reject);
  const second = factory(async (tools) => { await finish(tools); }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    // Round 1 collects three P2 candidates and asks for another round; one verification a round leaves two queued when the round limit stops the run.
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    assert.equal(before.pendingCandidates, 2);
    assert.equal(before.runVerdict, "correct", "nothing is verified yet, so nothing says the change is wrong");
    // Between the segments the user raises one: `pir feedback F-N priority P0`. Its row stays a candidate's.
    const raised = f.ctx.memory.findings.list({ status: "candidate" })[0];
    f.ctx.memory.findings.updateSeverity(raised.id, "P0");
    assert.equal(f.ctx.memory.findings.get(raised.id).status, "candidate");

    const after = await findIssues({ ...f.ctx, factory: second, options: { maxRounds: 3, maxVerificationsPerRound: 8, resume: { selector: before.runId } } });

    assert.equal(after.incomplete, false);
    // The verdict the resumed segment writes for the candidate is a verified finding's, and it carries the priority the row was given while the candidate waited.
    assert.equal(after.findings.find((finding) => finding.id === raised.id).severity, "P0", "the report shows the user's priority");
    assert.equal(after.runVerdict, "incorrect", "and the run's verdict is computed from it, as a fresh run's would have been had its reviewer proposed P0");
  } finally { f.cleanup(); }
});

test("resume: a review its reviewer completed at its findings cap, on a row still running, is written down by the resume as well — the cap is how the loop words a complete review, not work left (dogfood F-372)", async () => {
  const f = await fixture();
  const completing = factory(async (tools) => { await record(tools, 0); await finish(tools); }, async (tools) => {
    await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  try {
    // One finding confirmed under a cap of one, and a reviewer asking for no more rounds: the loop stops at the cap, checked as it always is before completion — and the process dies before the run is written down.
    const memory = f.ctx.memory;
    const finishRun = memory.findings.finishRun.bind(memory.findings);
    memory.findings.finishRun = () => { throw new Error("process died before writing the run down"); };
    await assert.rejects(findIssues({ ...f.ctx, factory: completing, options: { maxFindings: 1 } }), /process died before writing the run down/);
    memory.findings.finishRun = finishRun;
    const runId = memory.findings.latestRun("change").id;
    assert.equal(memory.findings.runById(runId).status, "running");
    memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);

    // Nothing is queued and the reviewer is done: there is no cap to raise and no work a raise would let in. The resume writes the run down, under the cap the run started with.
    const idle = idleFactory();
    const after = await findIssues({ ...f.ctx, factory: idle, options: { maxFindings: 1, resume: { selector: runId } } });
    assert.equal(idle.sessions.length, 0);
    assert.equal(after.resumed, true);
    assert.equal(after.stoppedBecause, "max findings reached (1)", "written as the run would have written itself down");
    assert.equal(after.incomplete, false);
    assert.deepEqual(after.findings.map((finding) => finding.status), ["confirmed"]);
    assert.equal(after.runVerdict, "incorrect");
    assert.equal(memory.findings.runById(runId).status, "completed");
    assert.equal(memory.checkpoints.load(runId).resumable, false);
  } finally { f.cleanup(); }
});

test("resume: a run that stopped at its findings cap with nothing a resume picks up is not resumable (dogfood F-269)", async () => {
  const f = await fixture();
  let verifiers = 0;
  const sessions = factory(async (tools) => {
    await record(tools, 0);
    await record(tools, 1);
    // The reviewer asks for no more rounds: with the queue drained there is nothing left to investigate.
    await finish(tools);
  }, async (tools) => {
    verifiers += 1;
    if (verifiers === 1) await submitVerdictWithEvidence(tools, { verdict: "uncertain", rationale: "The provider cut the response short", uncertaintyReason: "provider-error" }, "src/counter.ts");
    else await submitVerdictWithEvidence(tools, { verdict: "confirmed", rationale: "The arithmetic is wrong at src/counter.ts:1" }, "src/counter.ts");
  });
  const idle = idleFactory();
  try {
    const out = await findIssues({ ...f.ctx, factory: sessions, options: { maxFindings: 2 } });
    // The cap is checked before completion: such a run stops as "max findings reached", not "reviewer signaled completion".
    assert.equal(out.stoppedBecause, "max findings reached (2)");
    assert.equal(out.incomplete, true, "the verifier error left it incomplete");
    assert.equal(out.pendingCandidates, 0, "the queue drained");
    assert.equal(out.resumable, false, "the reviewer had signaled completion: a preflight would stop it at once");
    assert.equal(f.ctx.memory.checkpoints.load(out.runId).resumable, false, "so latest does not name it either");
    await assert.rejects(
      findIssues({ ...f.ctx, factory: idle, options: { maxFindings: 99, resume: { selector: out.runId } } }),
      refused(/has nothing a resume can continue: its reviewer signaled completion, and what it left unfinished — verification errors or a failed slice — is not work a resume picks up; start a new run$/),
    );
    assert.equal(idle.sessions.length, 0);
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("change"), null);
  } finally { f.cleanup(); }
});

test("resume: a run that stands complete with diff no session read is resumable — the ceiling refused its coverage pass (dogfood F-299, F-303)", async () => {
  const f = await fixture();
  // The reviewer reads none of the diff, records nothing and asks for no more rounds; the token ceiling then refuses the coverage pass. Nothing is incomplete.
  const first = factory(async (tools) => { await finish(tools); }, reject, false);
  const idle = idleFactory();
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxTokens: USAGE.totalTokens } });
    assert.equal(before.stoppedBecause, "reviewer signaled completion", "completion outranks the ceiling as the loop's reason");
    assert.equal(before.incomplete, false, "complete as it stands: nothing is queued and no verification errored, so no exit code moves");
    assert.equal(f.ctx.memory.findings.runById(before.runId).status, "completed");
    assert.equal(before.resumable, true, "diff no session has read is work a resume picks up");
    assert.equal(f.ctx.memory.checkpoints.load(before.runId).resumable, true, "the checkpoint says so beside a complete row");
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("change"), before.runId, "and latest names it");
    assert.equal(resumeHint(before), `pir find --resume ${before.runId} --max-tokens 18`, "a complete result prints the command that reads the rest");
    // Under the spent ceiling the preflight refuses, and says what moves it.
    await assert.rejects(
      findIssues({ ...f.ctx, factory: idle, options: { resume: { selector: before.runId } } }),
      refused(/stopped because reviewer signaled completion with its token ceiling spent and diff still unread: the coverage pass a resume would run needs --max-tokens above 12 tokens or unlimited \(try --max-tokens 18\)$/),
    );
    assert.equal(idle.sessions.length, 0);
    // Raised, and by id or by latest: the resumed segment's one round is the coverage pass, and with the diff read nothing is left to continue.
    const second = factory(async (tools) => {
      await tools("read_code").execute({ path: "src/counter.ts", revision: "head" });
      await finish(tools);
    }, reject, false);
    const after = await findIssues({ ...f.ctx, factory: second, options: { maxTokens: 100, resume: { selector: "latest" } } });
    assert.equal(after.runId, before.runId);
    assert.equal(after.resumed, true);
    assert.equal(second.sessions.length, 1, "one reviewer session: the coverage pass");
    assert.equal(after.rounds.filter((round) => round.coveragePass).length, 1);
    assert.equal(after.incomplete, false);
    assert.equal(after.resumable, false, "nothing is left: the queue is empty, the reviewer is done and the diff is read");
    assert.equal(resumeHint(after), null);
    assert.equal(f.ctx.memory.findings.runById(after.runId).status, "completed");
    assert.equal(f.ctx.memory.checkpoints.latestResumableRunId("change"), null);
    await assert.rejects(findIssues({ ...f.ctx, factory: idle, options: { maxTokens: 500, resume: { selector: before.runId } } }), refused(/is complete: there is nothing to continue/));
  } finally { f.cleanup(); }
});

/** A change large enough that round 1 fans out over slices (ADR 0027): five added files of about 11,300 diff characters each — two fit a slice, three do not. */
function sliceRepo() {
  const repo = createTempGitRepo("pir-resume-slices-");
  const base = "// base line 1\n// base line 2\n// base line 3\n";
  const names = ["a", "b", "c", "d", "e"];
  const added = (name) => Array.from({ length: 194 }, (_, index) => `export const value${name}_${String(index).padStart(4, "0")} = "${"v".repeat(24)}";\n`).join("");
  for (const name of names) repo.write(`src/${name}.ts`, base);
  repo.commit("baseline");
  for (const name of names) repo.write(`src/${name}.ts`, `${base}${added(name)}`);
  repo.commit("large change");
  return repo;
}

/** A slice session reads at head the new-side region of every hunk its delivered block carries — what its finish_round requires — then finishes. */
const sliceReviewer = async (tools, prompt) => {
  const block = prompt.slice(prompt.indexOf("=== SLICE DIFF"), prompt.indexOf("=== END SLICE DIFF ==="));
  assert.ok(block, "the prompt carries the slice's diff");
  const files = [...block.matchAll(/^## "([^"]+)" \[/gm)];
  for (const [index, file] of files.entries()) {
    const section = block.slice(file.index, files[index + 1]?.index ?? block.length);
    for (const match of section.matchAll(/@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/g)) {
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      await tools("read_code").execute({ path: file[1], revision: "head", startLine: start, endLine: start + Math.max(count, 1) - 1 });
    }
  }
  await finish(tools);
};

test("resume: a run continued from its round-0 checkpoint fans round 1 out over slices as a new run does (dogfood F-302)", async () => {
  const repo = sliceRepo();
  const dbPath = path.join(repo.dir, "memory.sqlite");
  let ctx = null;
  try {
    ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath });
    let died = false;
    const dying = factory(async (tools, prompt) => {
      if (!died) {
        // The first slice's session: the process dies inside round 1, before any slice is done.
        died = true;
        ctx.memory.close();
        throw new Error("process died");
      }
      await sliceReviewer(tools, prompt);
    }, reject, false);
    await assert.rejects(findIssues({ ...ctx, factory: dying, options: { slices: "auto" } }));
    const again = await createAppContext(repo.dir, { noSyncIndex: true, dbPath });
      try {
        const runId = again.memory.findings.latestRun("change").id;
        assert.equal(again.memory.checkpoints.load(runId).round, 0);
        again.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, runId);
        const second = factory(sliceReviewer, reject, false);
        const after = await findIssues({ ...again, factory: second, options: { slices: "auto", resume: { selector: runId } } });
        assert.equal(after.runId, runId);
        assert.equal(after.resumed, true);
        const prompts = second.prompts.filter((prompt) => prompt.role === "code reviewer").map((prompt) => prompt.text);
        assert.ok(prompts.length >= 2, `round 1 ran one session per slice: ${prompts.length}`);
        assert.ok(prompts.every((prompt) => /^SLICE \d+ OF \d+:/m.test(prompt)), "every reviewer session of the resumed round 1 is a slice session");
        assert.equal(after.rounds[0].slices?.total, prompts.length, "the round is recorded as a fan-out");
        assert.deepEqual(after.rounds[0].slices?.failed, []);
        assert.equal(after.incomplete, false, "every slice was reviewed as its own: none passed for a review nobody gave");
      } finally {
        try { again.memory.close(); } catch { /* already closed by the test */ }
      }
  } finally {
    try { ctx?.memory.close(); } catch { /* closed by the test */ }
    repo.cleanup();
  }
});

test("resume: a round 1 planned anew from the round-0 checkpoint leaves the failed slices of the attempt that died in it behind — a review whose every slice then succeeds is not incomplete (dogfood F-364)", async () => {
  const repo = sliceRepo();
  const dbPath = path.join(repo.dir, "memory.sqlite");
  let ctx = null;
  try {
    ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath });
    // Every slice's reviewer session fails to start, on both its attempts: the fan-out fails the round, and the failure path records every slice as failed beside a checkpoint that counts no round.
    const failing = factory(sliceReviewer, reject, false);
    failing.createSession = async (config) => {
      if (config.systemRole === "code reviewer") throw new Error("provider down");
      assert.fail("no other session is reached while every slice fails");
    };
    await assert.rejects(findIssues({ ...ctx, factory: failing, options: { slices: "auto" } }), /provider down/);
    const failed = ctx.memory.findings.latestRun("change");
    assert.equal(failed.status, "failed");
    const stored = ctx.memory.checkpoints.load(failed.id);
    assert.equal(stored.checkpoint.round, 0, "round 1 never completed");
    assert.equal(stored.checkpoint.loop.sliceFailures.length, 3, "and the attempt's failed slices were kept with it");
    assert.equal(stored.resumable, true);
    ctx.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, failed.id);

    // The resumed segment plans round 1 again and runs every slice; none fails now.
    const second = factory(sliceReviewer, reject, false);
    const after = await findIssues({ ...ctx, factory: second, options: { slices: "auto", resume: { selector: failed.id } } });
    assert.equal(after.runId, failed.id);
    assert.equal(after.resumed, true);
    assert.ok(second.sessions.length >= 2, `round 1 ran one session per slice: ${second.sessions.length}`);
    assert.equal(after.incomplete, false, "the slices of the attempt that died are not this segment's failures");
    assert.deepEqual(after.rounds[0].slices?.failed, []);
    assert.deepEqual(after.sliceFailures, [], "and no failed slice is in the run's outcome");
    assert.equal(ctx.memory.findings.runById(failed.id).status, "completed");
  } finally {
    try { ctx?.memory.close(); } catch { /* closed by the test */ }
    repo.cleanup();
  }
});

test("resume: a round-0 checkpoint that carries a queued candidate is resumed at the queue — no fan-out runs again, and the slice that failed is the run's failure still (dogfood F-408)", async () => {
  const repo = sliceRepo();
  const dbPath = path.join(repo.dir, "memory.sqlite");
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath });
  const delivered = (prompt) => [...prompt.matchAll(/^## "([^"]+)" \[/gm)].map((match) => match[1]);
  // Round 1's fan-out: the session over src/a.ts reports a candidate and finishes; the one over src/c.ts dies on each of its attempts, so its slice is recorded failed; and with the candidate queued, the drain that follows dies too — in the observer here. The failure path writes round 0 with the queue and the failure together.
  const first = factory(async (tools, prompt) => {
    if (delivered(prompt).includes("src/c.ts")) throw new Error("session died");
    if (delivered(prompt).includes("src/a.ts")) {
      const result = await tools("record_candidate").execute({
        title: "defect a", claim: "defect a: the value reader skips its guard", trigger: "reading a",
        category: "correctness", severity: "P1", entityKey: "Value.a",
        anchors: [{ path: "src/a.ts", startLine: 4 }], evidence: [{ kind: "code", path: "src/a.ts", startLine: 4, excerpt: "export const" }],
      });
      assert.ok(!result.text.startsWith("ERROR"), result.text);
    }
    await sliceReviewer(tools, prompt);
  }, async () => { assert.fail("no verifier is reached: the drain dies in the observer"); }, false);
  try {
    await assert.rejects(
      findIssues({ ...ctx, factory: first, options: { slices: "auto" }, onProgress: (event) => { if (event.type === "verify") throw new Error("observer died"); } }),
      /observer died/,
    );
    const failed = ctx.memory.findings.latestRun("change");
    assert.equal(failed.status, "failed");
    const stored = ctx.memory.checkpoints.load(failed.id);
    assert.equal(stored.checkpoint.round, 0, "round 1 never completed");
    assert.equal(stored.checkpoint.loop.sliceFailures.length, 1, "the slice whose sessions died is recorded with it");
    assert.equal(stored.checkpoint.loop.pending.length, 1, "and so is the candidate the other slice queued");
    assert.equal(stored.resumable, true);
    ctx.memory.store.run("UPDATE review_runs SET updated_at = ? WHERE id = ?", Date.now() - RESUME_HEARTBEAT_STALE_MS, failed.id);

    // The resumed round 1 drains the queue first, as any round with work queued does: no fan-out runs, so the failed slice is not run again — and is not forgotten either.
    const second = factory(async (tools, prompt) => {
      if (prompt.includes("=== SLICE DIFF")) await sliceReviewer(tools, prompt);
      else if (prompt.includes("COVERAGE PASS")) {
        // The pass that delivers the failed slice's hunks reads each delivered file at head, as its finish requires.
        for (const file of delivered(prompt)) {
          let request = { path: file };
          for (let page = 0; page < 100; page++) {
            const { text } = await tools("read_code").execute(request);
            const continuation = /^truncated: (?:true|false); continuation: (.+)$/m.exec(text)?.[1];
            if (continuation === "null") break;
            assert.ok(continuation, `read_code names its continuation:\n${text}`);
            request = JSON.parse(continuation);
          }
        }
        await finish(tools);
      } else { await readWholeDiff(tools); await finish(tools); }
    }, async (tools) => { await submitVerdictWithEvidence(tools, { verdict: "rejected", rationale: "The caller rules this input out" }, "src/a.ts"); }, false);
    const after = await findIssues({ ...ctx, factory: second, options: { slices: "auto", resume: { selector: failed.id } } });
    assert.equal(after.runId, failed.id);
    assert.equal(after.resumed, true);
    assert.ok(!second.prompts.some((prompt) => prompt.role === "code reviewer" && prompt.text.includes("=== SLICE DIFF")), "no slice session ran again");
    assert.equal(second.prompts.filter((prompt) => prompt.role === "finding verifier").length, 1, "the queued candidate was verified where it stood");
    assert.equal(after.incomplete, true, "the slice that failed makes the run incomplete, as it does in a run that never stopped");
    assert.deepEqual(after.sliceFailures.map((failure) => failure.slice), stored.checkpoint.loop.sliceFailures.map((failure) => failure.slice), "and it is the same slice");
  } finally {
    try { ctx.memory.close(); } catch { /* closed by the test */ }
    repo.cleanup();
  }
});

test("resume: the run-end event of a resumed segment carries the run's duration, as its report does (dogfood F-296)", async () => {
  const f = await fixture();
  // The first segment takes a measurable time, so a duration that leaves it out is told apart.
  const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
  const first = factory(async (tools) => {
    for (let i = 0; i < 2; i++) await record(tools, i);
    await pause();
    await finish(tools);
  }, reject);
  const second = factory(async (tools) => { await finish(tools); }, reject);
  const ends = [];
  const off = onRunEvent((event) => { if (event.kind === "run-end") ends.push(event); });
  try {
    const before = await findIssues({ ...f.ctx, factory: first, options: { maxRounds: 1, maxVerificationsPerRound: 1 } });
    const after = await findIssues({ ...f.ctx, factory: second, options: { maxRounds: 3, maxVerificationsPerRound: 8, resume: { selector: before.runId } } });
    assert.equal(after.resumed, true);
    assert.deepEqual(ends.map((event) => event.runId), [before.runId, before.runId], "one run-end per segment, under the run's own id");
    assert.ok(ends[0].durationMs >= 30, `the first segment's duration is measurable: ${ends[0].durationMs}`);
    assert.ok(ends[1].durationMs >= ends[0].durationMs, `the resumed segment's event counts the segment before it: ${ends[1].durationMs} vs ${ends[0].durationMs}`);
    assert.ok(Math.abs(ends[1].durationMs - after.durationMs) <= 10, `the event says what the report says: ${ends[1].durationMs} vs ${after.durationMs}`);
    assert.equal(ends[1].usage.totalTokens, after.usage.totalTokens, "as it already did for usage");
  } finally {
    off();
    f.cleanup();
  }
});

test("resume: a checkpoint under this pir's own schema that it cannot read is refused as content it cannot read, not as another schema (dogfood F-371)", async () => {
  const f = await fixture();
  const idle = idleFactory();
  try {
    const before = await findIssues({ ...f.ctx, factory: factory(async (tools) => { await record(tools, 0); await finish(tools, ["the counter's callers"]); }, reject), options: { maxRounds: 1 } });
    assert.equal(before.resumable, true);
    // The schema number is this pir's; what is stored under it is not a checkpoint.
    f.ctx.memory.store.run("UPDATE run_checkpoints SET checkpoint = ? WHERE run_id = ?", "{}", before.runId);
    await assert.rejects(
      findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 3, resume: { selector: before.runId } } }),
      refused(/has a checkpoint this pir cannot read \(schema 1: its content is not a checkpoint this pir can read: truncated, or written under a build that read more into the schema than this one does\)$/),
    );
    assert.equal(idle.sessions.length, 0);
    // One written under another schema is told apart by its number.
    f.ctx.memory.store.run("UPDATE run_checkpoints SET schema_version = 2 WHERE run_id = ?", before.runId);
    await assert.rejects(
      findIssues({ ...f.ctx, factory: idle, options: { maxRounds: 3, resume: { selector: before.runId } } }),
      refused(/has a checkpoint this pir cannot read \(schema 2: this pir reads schema 1\)$/),
    );
  } finally { f.cleanup(); }
});
