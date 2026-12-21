import type { SessionUsage } from "../agents/types.js";

/**
 * Ceilings are opt-in (ADR 0006, amended 2026-12-07). `find` and `audit`
 * build the same budget shape: nothing is capped unless the caller asks for
 * it — `maxTokens` for an explicit `--max-tokens N`, `maxWallClockMs` for a
 * wall clock. Rounds and the findings cap are what bound a run by default.
 *
 * ADR 0006 gave `find` two default prompt-side ceilings (1.2M reviewer +
 * 0.8M verifier input tokens). In production a large reviewer session's
 * prompt tokens are ~94% re-reads of its own accumulated context (median
 * over 60 large real sessions: 63 tool calls, 2.5M prompt tokens), so a
 * thorough review of a medium or large change crossed them before the diff
 * had been read and was truncated with hunks unread, failing downstream
 * merge gates. The maintainer chose thoroughness by default; cost stays
 * bounded by rounds, the findings cap and a wall clock where one is set,
 * and — when an operator wants a hard token bound — `--max-tokens N`.
 *
 * The per-role accounting survives the ceilings that used to read it: it is
 * what made that truncation measurable, and what any future ceiling decision
 * has to be checked against (ADR 0006's tightening protocol).
 */

/** The session kind a charge belongs to; per-role attribution is accounting only — no ceiling reads it. */
export type BudgetRole = "reviewer" | "verifier";

export type BudgetCeilingKind = "tokens" | "wall-clock";

export interface BudgetCeilingHit {
  kind: BudgetCeilingKind;
  /** Human-readable stop reason; becomes `stoppedBecause` when it ends the run. */
  reason: string;
}

export interface BudgetOptions {
  maxRounds: number;
  /**
   * Explicit whole-run ceiling over measured total tokens (`--max-tokens`).
   * Checked between sessions; an in-flight model turn may exceed the limit.
   * Undefined means no ceiling. Hard: it also refuses new verifier
   * admissions mid-drain.
   */
  maxTokens?: number;
  maxWallClockMs?: number;
}

/**
 * Prompt-side tokens: everything the model had to read. The four SDK buckets
 * are disjoint (session-factory.ts), so `inputTokens` alone is uncached input
 * only — a caching provider would otherwise move tokens out of the per-role
 * accounting without changing the prompt volume. Missing buckets (partial
 * injected usage) count as zero rather than poisoning the sum with NaN.
 */
export function inputTokensOf(usage: SessionUsage): number {
  return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

/**
 * Field-by-field sum of two measured usages (durations and tool-call counters
 * included); the caller owns the returned object. Budget uses it for its
 * running total, and callers that aggregate sessions without ceiling
 * accounting — memory bootstrap, extension usage reporting — reuse it so the
 * sum semantics stay defined in one place.
 */
export function addSessionUsage(target: SessionUsage, addend: SessionUsage): SessionUsage {
  const sum = { ...target };
  for (const key of Object.keys(sum) as Array<keyof SessionUsage>) {
    sum[key] += addend[key];
  }
  return sum;
}

/**
 * What a run checkpoint carries of a budget, so that a resumed segment
 * continues the run's accounting instead of starting a second one.
 */
export interface BudgetSnapshot {
  spentTokens: number;
  spentInputTokens: number;
  spentReviewerInput: number;
  spentVerifierInput: number;
  /** The summed measured usage so far; null when no session reported any. */
  usage: SessionUsage | null;
  missingUsage: boolean;
  /** Active time of the earlier segments, for the run's reported duration. */
  priorDurationMs: number;
}

export class Budget {
  private spentTokens = 0;
  private spentInputTokens = 0;
  private spentReviewerInput = 0;
  private spentVerifierInput = 0;
  private measured?: SessionUsage;
  private missingUsage = false;
  private readonly startedAt = Date.now();
  private priorDurationMs = 0;

  constructor(private readonly options: BudgetOptions) {}

  get tokenEstimate(): number { return this.spentTokens; }
  /** Prompt-side (input) estimate across every role — the budget's accounting. */
  get inputTokenEstimate(): number { return this.spentInputTokens; }
  get reviewerInputTokens(): number { return this.spentReviewerInput; }
  get verifierInputTokens(): number { return this.spentVerifierInput; }
  get elapsedMs(): number { return Date.now() - this.startedAt; }
  /** The earlier segments' active time plus this one's. A wall-clock ceiling reads `elapsedMs` alone: it measures one process. */
  get totalDurationMs(): number { return this.priorDurationMs + this.elapsedMs; }
  get usage(): SessionUsage | undefined { return this.measured ? { ...this.measured } : undefined; }
  get usageComplete(): boolean { return this.measured !== undefined && !this.missingUsage; }

  snapshot(): BudgetSnapshot {
    return {
      spentTokens: this.spentTokens,
      spentInputTokens: this.spentInputTokens,
      spentReviewerInput: this.spentReviewerInput,
      spentVerifierInput: this.spentVerifierInput,
      usage: this.measured ? { ...this.measured } : null,
      missingUsage: this.missingUsage,
      priorDurationMs: this.totalDurationMs,
    };
  }

  /**
   * A budget that continues a snapshot's accounting under new ceilings. The
   * token spend carries over — a ceiling that silently restarted would be no
   * ceiling — while the wall clock starts afresh, because it measures one
   * process and a resumed run is a new one.
   */
  static restore(snapshot: BudgetSnapshot, options: BudgetOptions): Budget {
    const budget = new Budget(options);
    budget.spentTokens = snapshot.spentTokens;
    budget.spentInputTokens = snapshot.spentInputTokens;
    budget.spentReviewerInput = snapshot.spentReviewerInput;
    budget.spentVerifierInput = snapshot.spentVerifierInput;
    budget.measured = snapshot.usage ? { ...snapshot.usage } : undefined;
    budget.missingUsage = snapshot.missingUsage;
    budget.priorDurationMs = snapshot.priorDurationMs;
    return budget;
  }

  chargeText(...texts: Array<string | undefined>): void {
    this.missingUsage = true;
    for (const text of texts) {
      if (text) this.addEstimate(Math.ceil(text.length / 4));
    }
  }

  /**
   * Charge one session's usage. `role` attributes the prompt-side spend to
   * that role's accounting counter; unset means the charge counts only toward
   * the whole-run totals (audit, and estimates that cannot be attributed).
   */
  chargeSession(usage: SessionUsage | undefined, role?: BudgetRole, ...fallback: Array<string | undefined>): void {
    if (!usage) {
      // No measured usage: the fallback texts are prompt-side content, so the
      // estimate is attributed to the role it was spent on.
      this.missingUsage = true;
      for (const text of fallback) {
        if (text) this.addEstimate(Math.ceil(text.length / 4), role);
      }
      return;
    }
    this.spentTokens += usage.totalTokens;
    const input = inputTokensOf(usage);
    this.spentInputTokens += input;
    if (role === "reviewer") this.spentReviewerInput += input;
    else if (role === "verifier") this.spentVerifierInput += input;
    if (!this.measured) {
      this.measured = { ...usage };
      return;
    }
    this.measured = addSessionUsage(this.measured, usage);
  }

  /**
   * Any ceiling that stops the next session from starting: the explicit
   * whole-run token ceiling, then the wall clock.
   */
  ceilingHit(): BudgetCeilingHit | null {
    return this.hardCeilingHit();
  }

  /**
   * Ceilings that must also stop *verifier admissions mid-drain*: the explicit
   * `--max-tokens` ceiling and the wall clock. The default role ceilings and
   * their grace are gone (ADR 0006 amendment), so every remaining ceiling is
   * hard and this equals `exhausted()`; it stays as the drain's named gate so
   * a future graceful ceiling has exactly one place to be excluded.
   */
  hardExhausted(): string | null {
    return this.hardCeilingHit()?.reason ?? null;
  }

  exhausted(): string | null {
    return this.ceilingHit()?.reason ?? null;
  }

  private hardCeilingHit(): BudgetCeilingHit | null {
    if (this.options.maxTokens !== undefined && this.spentTokens >= this.options.maxTokens) {
      return { kind: "tokens", reason: `token budget exhausted (${this.missingUsage ? "~" : ""}${this.spentTokens} tokens)` };
    }
    if (this.options.maxWallClockMs && this.elapsedMs >= this.options.maxWallClockMs) {
      return { kind: "wall-clock", reason: `wall-clock budget exhausted (${Math.round(this.elapsedMs / 1000)}s)` };
    }
    return null;
  }

  private addEstimate(tokens: number, role?: BudgetRole): void {
    this.spentTokens += tokens;
    this.spentInputTokens += tokens;
    if (role === "reviewer") this.spentReviewerInput += tokens;
    else if (role === "verifier") this.spentVerifierInput += tokens;
  }
}
