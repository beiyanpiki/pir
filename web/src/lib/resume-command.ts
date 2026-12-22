import type { RunResumeView } from "./types";

/**
 * The resume command generator (ADR 0029). The web tier is GET-only — it
 * never starts a review — so its whole part in a resume is to say whether
 * the run can be continued and build the command that does it, for the
 * operator to run in a terminal: `pir find --resume` for a change review,
 * `pir audit --resume` for an audit (Part II), which has no rounds to raise.
 * Everything here is pure so the command the dialog copies is tested without
 * a browser.
 */

/**
 * The stop-policy fields the dialog lets the operator raise; a limit it does
 * not raise is inherited. And what a resume cannot inherit (ADR 0029 decision
 * 2): the `--rule` path and the user background the run started with, which
 * the checkpoint keeps only as hashes — asked for when the run had them.
 */
export interface ResumeDraft {
  maxRounds: string;
  maxTokens: string;
  maxFindings: string;
  rule: string;
  backgroundFile: string;
  background: string;
  force: boolean;
}

/**
 * What the dialog opens with: the limits that let the run get past what
 * stopped it (`resume.suggested`), else the run's own. `looksLive` starts the
 * force switch on — the operator opening the dialog on a run whose heartbeat
 * is still fresh is the one who knows whether its process is gone.
 */
export function initialResumeDraft(resume: RunResumeView): ResumeDraft {
  const limits = resume.limits;
  const suggested = resume.suggested;
  const text = (value: number | null): string => (value === null ? "unlimited" : String(value));
  const rounds = suggested.maxRounds ?? limits?.maxRounds ?? null;
  const tokens = suggested.maxTokens !== undefined ? suggested.maxTokens : limits?.maxTokens ?? null;
  const findings = suggested.maxFindings !== undefined ? suggested.maxFindings : limits?.maxFindings ?? null;
  return {
    maxRounds: rounds === null ? "" : text(rounds),
    maxTokens: text(tokens),
    maxFindings: text(findings),
    rule: "",
    backgroundFile: "",
    background: "",
    force: resume.looksLive,
  };
}

/** A draft field's value: a positive integer, `null` for unlimited, `undefined` for something the flag would reject. */
function parseLimit(raw: string): number | null | undefined {
  const text = raw.trim().toLowerCase();
  if (text === "" || text === "unlimited") return null;
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * The flags for a draft: each limit the draft changes from the run's own
 * stop policy, in a stable order, and `--resume-force` when the switch is on.
 * A limit left at the run's own value adds no flag — a resume inherits it.
 * A rule file or a background the run started with is never inherited: the
 * draft has to give it again, as the same path or the same text. An audit
 * has no `--max-rounds` (the CLI refuses it), so its draft's rounds field
 * is never read. `errors` is non-empty when a field is not a value the
 * flag accepts; the dialog shows them and offers no command until they
 * are fixed.
 */
export function resumeFlags(resume: RunResumeView, draft: ResumeDraft): { flags: string[]; errors: string[] } {
  const flags: string[] = [];
  const errors: string[] = [];
  const limits = resume.limits;
  const changed = (value: number | null, inherited: number | null | undefined): boolean =>
    limits === null || value !== inherited;
  const rule = draft.rule.trim();
  const backgroundFile = draft.backgroundFile.trim();
  const background = draft.background;
  if (resume.mode !== "audit" && draft.maxRounds.trim() !== "") {
    const rounds = parseLimit(draft.maxRounds);
    if (rounds === undefined || rounds === null) errors.push("max rounds must be a positive whole number");
    // The preflight's own rule: a run stopped by its reviewer's completion runs a coverage pass next, which bypasses the round limit, so its rounds need no raise (ADR 0029 decision 4; dogfood F-299).
    else if (resume.stoppedBecause !== "reviewer signaled completion" && rounds <= resume.roundsUsed) errors.push(`max rounds must be above the ${resume.roundsUsed} already run`);
    else if (changed(rounds, limits?.maxRounds)) flags.push("--max-rounds", String(rounds));
  }
  if (draft.maxTokens.trim() !== "") {
    const tokens = parseLimit(draft.maxTokens);
    if (tokens === undefined) errors.push("max tokens must be a positive whole number or unlimited");
    else if (tokens !== null && tokens <= resume.tokensSpent) errors.push(`max tokens must be above the ${resume.tokensSpent} already spent, or unlimited`);
    else if (changed(tokens, limits?.maxTokens)) flags.push("--max-tokens", tokens === null ? "unlimited" : String(tokens));
  }
  if (draft.maxFindings.trim() !== "") {
    const findings = parseLimit(draft.maxFindings);
    if (findings === undefined) errors.push("max findings must be a positive whole number or unlimited");
    else if (changed(findings, limits?.maxFindings)) flags.push("--max-findings", findings === null ? "unlimited" : String(findings));
  }
  // What the checkpoint keeps as a hash cannot be inherited: the run's own rule file and background are given again.
  if (resume.needsRule) {
    if (rule === "") errors.push("this run started with a project rule file — give its --rule path again; a resume cannot inherit it");
    else flags.push("--rule", shellQuote(rule));
  }
  if (resume.needsBackground) {
    if (backgroundFile !== "" && background.trim() !== "") errors.push("pass the background as a file or as text, not both");
    else if (backgroundFile !== "") flags.push("--background-file", shellQuote(backgroundFile));
    else if (background.trim() !== "") flags.push("--background", shellQuote(background));
    else errors.push("this run started with a user background — give the same text or file again; a resume cannot inherit it");
  }
  if (draft.force) flags.push("--resume-force");
  return { flags, errors };
}

/** A value the way a POSIX shell reads it literally — the quoting the CLI's printed `resume:` command uses (`shellQuote` in src/core/resume.ts), kept the same line for line: in single quotes, and `$'…'` for one with line breaks, which would else break a one-line command. */
export function shellQuote(value: string): string {
  if (!/[\r\n]/.test(value)) return `'${value.replace(/'/g, "'\\''")}'`;
  return `$'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r/g, "\\r").replace(/\n/g, "\\n")}'`;
}

/** The local command the dialog shows: `pir find --resume <run id> <flags>`, or `pir audit --resume` for an audit. */
export function resumeCommandFor(mode: "change" | "audit", runId: string, flags: readonly string[]): string {
  return ["pir", mode === "audit" ? "audit" : "find", "--resume", runId, ...flags].join(" ");
}

/**
 * The same command sent to this server: `--server <origin>` appended — or
 * null for a draft the CLI refuses to forward. `--rule` and
 * `--background-file` name files on the caller's machine (ADR 0010, ADR 0016),
 * so a server command carrying one exits 2 as printed (dogfood F-357).
 */
export function remoteResumeCommand(local: string, origin: string, flags: readonly string[] = []): string | null {
  if (flags.includes("--rule") || flags.includes("--background-file")) return null;
  return `${local} --server ${origin}`;
}
