import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initialResumeDraft,
  remoteResumeCommand,
  resumeCommandFor,
  resumeFlags,
  shellQuote,
} from "../../web/src/lib/resume-command.ts";
import { shellQuote as cliShellQuote } from "../../dist/core/resume.js";

// ADR 0029: the web tier only builds the command; these pin the draft the
// dialog opens with, the flags it composes and the limits it refuses.

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const LIMITS = { maxRounds: 12, maxTokens: null, maxWallClockMs: null, maxFindings: 10, maxVerificationsPerRound: 8, verifyConcurrency: 1, minConfidence: 0 };

const resume = (over = {}) => ({
  resumable: true, mode: "change", reason: null, complete: false, stoppedBecause: "max rounds reached (12)", roundsUsed: 12, tokensSpent: 29_467,
  usageComplete: true, pendingCandidates: 2, limits: LIMITS, suggested: { maxRounds: 18 }, looksLive: false, needsRule: false, needsBackground: false, ...over,
});

// The dialog offers a command only for a draft without errors: a helper that read the flags alone pinned commands it never shows (dogfood F-360).
const command = (view, draft = initialResumeDraft(view)) => {
  const { flags, errors } = resumeFlags(view, draft);
  assert.deepEqual(errors, [], "a draft with an error offers no command");
  return resumeCommandFor(view.mode, RUN_ID, flags);
};

test("resume command: the dialog opens on the raised limit and adds only what the draft changes", () => {
  const view = resume();
  assert.deepEqual(initialResumeDraft(view), { maxRounds: "18", maxTokens: "unlimited", maxFindings: "10", rule: "", backgroundFile: "", background: "", force: false });
  assert.deepEqual(resumeFlags(view, initialResumeDraft(view)), { flags: ["--max-rounds", "18"], errors: [] });
  assert.equal(command(view), `pir find --resume ${RUN_ID} --max-rounds 18`);

  // Nothing to raise (the run stopped on something a new process resets): no flag, a bare resume.
  const converged = resume({ stoppedBecause: "converged: no new information in the last rounds", roundsUsed: 5, suggested: {} });
  assert.deepEqual(resumeFlags(converged, initialResumeDraft(converged)), { flags: [], errors: [] });
  assert.equal(command(converged), `pir find --resume ${RUN_ID}`);
});

test("resume command: token and findings ceilings, and raising a ceiling to unlimited", () => {
  const tokens = resume({ stoppedBecause: "token budget exhausted (29467 tokens)", limits: { ...LIMITS, maxRounds: 2, maxTokens: 29_467 }, suggested: { maxTokens: 44_201 }, roundsUsed: 1 });
  assert.equal(initialResumeDraft(tokens).maxTokens, "44201");
  assert.equal(command(tokens), `pir find --resume ${RUN_ID} --max-tokens 44201`);

  const unlimited = resume({ stoppedBecause: "token budget exhausted (100 tokens)", roundsUsed: 5, tokensSpent: 100, limits: { ...LIMITS, maxTokens: 100 }, suggested: { maxTokens: null } });
  assert.equal(initialResumeDraft(unlimited).maxTokens, "unlimited");
  assert.equal(command(unlimited), `pir find --resume ${RUN_ID} --max-tokens unlimited`);

  // A capped run at its round cap: the suggestion carries the rounds too, as `suggestResumeLimits` gives them (dogfood F-301), so the command the dialog builds is one the preflight accepts (dogfood F-328).
  const capped = resume({ stoppedBecause: "max findings reached (10)", limits: { ...LIMITS, maxFindings: 10 }, suggested: { maxRounds: 18, maxFindings: 20 } });
  assert.equal(command(capped), `pir find --resume ${RUN_ID} --max-rounds 18 --max-findings 20`);

  const raised = resume({ stoppedBecause: "token budget exhausted (1 tokens)", tokensSpent: 5, limits: { ...LIMITS, maxTokens: 100 }, suggested: { maxRounds: 20, maxTokens: 500, maxFindings: null } });
  assert.equal(command(raised), `pir find --resume ${RUN_ID} --max-rounds 20 --max-tokens 500 --max-findings unlimited`, "a stable order, every changed limit at once");
});

test("resume command: a run stopped by its reviewer's completion needs no rounds — a coverage pass follows (dogfood F-299)", () => {
  // Complete with diff left unread: the checkpoint says resumable, the ceiling that refused the pass is raised, and the rounds stand.
  const view = resume({ stoppedBecause: "reviewer signaled completion", roundsUsed: 2, tokensSpent: 85_000_000, pendingCandidates: 0, limits: { ...LIMITS, maxRounds: 2, maxTokens: 85_000_000 }, suggested: { maxTokens: 127_500_000 } });
  assert.equal(initialResumeDraft(view).maxRounds, "2");
  assert.deepEqual(resumeFlags(view, initialResumeDraft(view)), { flags: ["--max-tokens", "127500000"], errors: [] }, "the round limit at the rounds already used is not an error: the pass bypasses it");
  assert.equal(command(view), `pir find --resume ${RUN_ID} --max-tokens 127500000`);
  // Any other stop at its round cap is refused for its rounds, as the preflight refuses it: a suggestion that names the cap alone builds no command.
  const capped = resume({ stoppedBecause: "max findings reached (10)", roundsUsed: 12, suggested: { maxFindings: 20 } });
  assert.deepEqual(resumeFlags(capped, initialResumeDraft(capped)).errors, ["max rounds must be above the 12 already run"]);
});

test("resume command: --resume-force rides along for a run that looks live", () => {
  const live = resume({ looksLive: true, stoppedBecause: null, roundsUsed: 1, limits: { ...LIMITS, maxRounds: 2 }, suggested: {} });
  const draft = initialResumeDraft(live);
  assert.equal(draft.force, true, "the switch starts on: the operator opening the dialog is the one who knows whether the process is gone");
  assert.equal(command(live, draft), `pir find --resume ${RUN_ID} --resume-force`);
  assert.equal(command(live, { ...draft, force: false }), `pir find --resume ${RUN_ID}`);
});

test("resume command: a limit the preflight would refuse is an error, and no command is built", () => {
  const view = resume();
  const errorsFor = (patch) => resumeFlags(view, { ...initialResumeDraft(view), ...patch }).errors;
  assert.match(errorsFor({ maxRounds: "12" }).join(), /max rounds must be above the 12 already run/);
  assert.match(errorsFor({ maxRounds: "3" }).join(), /max rounds must be above the 12 already run/);
  assert.match(errorsFor({ maxRounds: "abc" }).join(), /max rounds must be a positive whole number/);
  assert.match(errorsFor({ maxRounds: "0" }).join(), /max rounds must be a positive whole number/);
  assert.match(errorsFor({ maxRounds: "unlimited" }).join(), /max rounds must be a positive whole number/);
  assert.match(errorsFor({ maxTokens: "29467" }).join(), /max tokens must be above the 29467 already spent, or unlimited/);
  assert.match(errorsFor({ maxTokens: "-5" }).join(), /max tokens must be a positive whole number or unlimited/);
  assert.match(errorsFor({ maxFindings: "many" }).join(), /max findings must be a positive whole number or unlimited/);
  assert.equal(resumeFlags(view, { ...initialResumeDraft(view), maxFindings: "unlimited" }).errors.length, 0, "unlimited is a valid findings ceiling");
  assert.deepEqual(resumeFlags(view, { ...initialResumeDraft(view), maxFindings: "unlimited" }).flags, ["--max-rounds", "18", "--max-findings", "unlimited"]);
  // An empty field adds no flag at all — the run's own value is inherited.
  assert.deepEqual(resumeFlags(view, { ...initialResumeDraft(view), maxRounds: "", maxTokens: "" }), { flags: [], errors: [] });
});

test("resume command: a rule file or a background the run started with is asked for again, quoted for a shell (dogfood F-274)", () => {
  const withInputs = resume({ needsRule: true, needsBackground: true });
  // Nothing given: no command, and the error says what the run needs — the checkpoint keeps these as hashes only.
  assert.deepEqual(resumeFlags(withInputs, initialResumeDraft(withInputs)), {
    flags: ["--max-rounds", "18"],
    errors: ["this run started with a project rule file — give its --rule path again; a resume cannot inherit it", "this run started with a user background — give the same text or file again; a resume cannot inherit it"],
  });
  // Given as the run started: the path, and the text with its quotes escaped the way the CLI prints it.
  const asText = { ...initialResumeDraft(withInputs), rule: "docs/review-rules.md", background: "Focus on the payment flow's error paths" };
  assert.deepEqual(resumeFlags(withInputs, asText), {
    flags: ["--max-rounds", "18", "--rule", "'docs/review-rules.md'", "--background", "'Focus on the payment flow'\\''s error paths'"],
    errors: [],
  });
  assert.equal(command(withInputs, asText), `pir find --resume ${RUN_ID} --max-rounds 18 --rule 'docs/review-rules.md' --background 'Focus on the payment flow'\\''s error paths'`);
  // A file instead of the text; both at once is refused by neither flag's meaning.
  const asFile = { ...initialResumeDraft(withInputs), rule: "docs/review-rules.md", backgroundFile: "context/billing.md" };
  assert.deepEqual(resumeFlags(withInputs, asFile).flags, ["--max-rounds", "18", "--rule", "'docs/review-rules.md'", "--background-file", "'context/billing.md'"]);
  assert.deepEqual(resumeFlags(withInputs, { ...asFile, background: "and text too" }).errors, ["pass the background as a file or as text, not both"]);
  // A run that started with neither asks for nothing, whatever the draft holds.
  assert.deepEqual(resumeFlags(resume(), { ...initialResumeDraft(resume()), rule: "ignored.md", background: "ignored" }).flags, ["--max-rounds", "18"]);
  // The quoting is the CLI's own, so the command the dialog builds runs as the one it prints does.
  for (const value of ["plain path.md", "it's", "multi\nline", "both ' and \" and $HOME && ;"]) assert.equal(shellQuote(value), cliShellQuote(value));
});

test("resume command: an audit is continued by its own command, and has no rounds to raise", () => {
  const audit = resume({
    mode: "audit", stoppedBecause: "token budget exhausted (85 tokens)", roundsUsed: 3, tokensSpent: 85, pendingCandidates: 0,
    limits: { ...LIMITS, maxRounds: null, maxTokens: 100 }, suggested: { maxTokens: 150 },
  });
  assert.deepEqual(initialResumeDraft(audit), { maxRounds: "", maxTokens: "150", maxFindings: "10", rule: "", backgroundFile: "", background: "", force: false }, "an audit has no rounds ceiling, so the field opens empty");
  assert.equal(command(audit), `pir audit --resume ${RUN_ID} --max-tokens 150`);
  // `audit --max-rounds` is refused by the CLI: a rounds value in an audit's draft is never a flag, and never an error.
  assert.deepEqual(resumeFlags(audit, { ...initialResumeDraft(audit), maxRounds: "9" }), { flags: ["--max-tokens", "150"], errors: [] });
});

test("resume command: the remote form appends --server with the page's origin", () => {
  const local = command(resume());
  assert.equal(remoteResumeCommand(local, "https://pir.example:8790"), `${local} --server https://pir.example:8790`);
});

test("resume command: no server command for a draft the CLI refuses to forward — a rule file or a background file is a path on this machine (dogfood F-357)", () => {
  const local = `pir find --resume ${RUN_ID} --max-rounds 18`;
  assert.equal(remoteResumeCommand(local, "https://pir.example:8790", ["--max-rounds", "18"]), `${local} --server https://pir.example:8790`);
  // Inline text is forwarded (ADR 0016); a file path is not (ADR 0010, ADR 0016).
  assert.equal(remoteResumeCommand(local, "https://pir.example:8790", ["--background", "'the rollout'"]), `${local} --server https://pir.example:8790`);
  assert.equal(remoteResumeCommand(local, "https://pir.example:8790", ["--background-file", "'/tmp/bg.md'"]), null);
  assert.equal(remoteResumeCommand(local, "https://pir.example:8790", ["--rule", "'.pir/rule.json'"]), null);
});
