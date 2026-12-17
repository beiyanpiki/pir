import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { currentDefaultModelSpec } from "../agents/pi-models.js";
import type { SessionUsage } from "../agents/types.js";

/**
 * The usage record `pi.appendUsage()` accepts (pi ≥ 1.8.0). Declared
 * structurally because the SDK package root does not export `UsageRecord`,
 * and pir keeps compiling against hosts where the API does not exist yet.
 * The host's footer and session stats only read the token buckets and
 * `cost.total`; `provider`/`model` are display labels for the cost
 * breakdown, never re-pricing inputs.
 */
export interface HostUsageRecord {
  kind: string;
  provider: string;
  model: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  };
  note?: string;
}

/** Split a model spec into its display label pair; bare or missing specs degrade gracefully. */
export function splitModelSpec(spec: string | undefined): { provider: string; model: string } {
  if (!spec) return { provider: "pi", model: "default" };
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return { provider: "pi", model: spec };
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
}

/** Map one pir run's measured usage onto the record shape the host appends. */
export function toHostUsageRecord(
  usage: SessionUsage,
  spec: string | undefined,
  kind: string,
  note?: string,
): HostUsageRecord {
  const { provider, model } = splitModelSpec(spec);
  return {
    kind,
    provider,
    model,
    usage: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
      totalTokens: usage.totalTokens,
      // pir's aggregate carries one total; the per-bucket catalog split is
      // not retained, and the host only sums `total` anyway.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost },
    },
    ...(note ? { note } : {}),
  };
}

/**
 * Append one run's usage to the host session. Best-effort by contract: hosts
 * without `appendUsage` (pi < 1.8.0) are skipped silently, and a throwing
 * host implementation must never fail the review that produced the usage.
 */
export function appendRunUsage(
  pi: ExtensionAPI,
  usage: SessionUsage | undefined,
  details: { kind: string; note?: string; modelSpec?: string },
): boolean {
  if (!usage) return false;
  const record = toHostUsageRecord(
    usage,
    details.modelSpec ?? currentDefaultModelSpec(),
    details.kind,
    details.note,
  );
  const host = pi as { appendUsage?: (record: HostUsageRecord) => void };
  if (typeof host.appendUsage !== "function") return false;
  try {
    host.appendUsage(record);
    return true;
  } catch {
    return false;
  }
}
