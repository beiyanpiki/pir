import type { ChangedFile, ChangeSet } from "../changes/change-set.js";
import type { CodeMapProvider, FileSymbol, FileSymbolMap } from "../codemap/types.js";

/**
 * ADR 0026: the bounded structural map of a change — which definitions each
 * changed file touches, and who calls them with call-site lines — computed
 * once per run and handed to every change-mode reviewer session.
 *
 * Real reviewer sessions barely reached for the structural index on their own
 * (about 15 `find_*` calls in ~3,100 tool calls across 45 sessions) and
 * answered who-calls-this with `search_text`. A change is most often broken
 * where its edited symbols are used, so the supervisor reads that
 * neighborhood out of the index for every session instead of hoping each
 * model navigates to it.
 *
 * The index is unpinned: every line here is navigation for the reviewer, never
 * evidence, and the prompt says so. The map only ever degrades — an option
 * cap, a provider error, a passed deadline all leave something out; none of
 * them can fail the review.
 */

/** One definition of a changed file whose extent meets a hunk, with the hunks it meets (ascending). */
export interface ChangedSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  hunkIndexes: number[];
}

/** One call site of a changed symbol: caller `name` at `path:line`. `changed` — the caller's file is part of this change. */
export interface StructureSite {
  symbol: string;
  name: string;
  path: string;
  line: number;
  changed: boolean;
}

export interface StructureFile {
  path: string;
  symbols: ChangedSymbol[];
  sites: StructureSite[];
}

/** The prompt-facing projection: plain data, no provider types. */
export interface StructureContext {
  files: StructureFile[];
  truncated: boolean;
}

export interface ChangeStructure {
  context: StructureContext;
  stats: { files: number; indexedFiles: number; symbols: number; sites: number; changedSites: number };
  truncated: boolean;
}

export interface ChangeStructureOptions {
  maxFiles: number;
  maxSymbolsPerFile: number;
  maxSymbols: number;
  maxCallersPerSymbol: number;
  maxSitesPerFile: number;
  maxRelationCalls: number;
  concurrency: number;
  timeBudgetMs: number;
}

/**
 * Internal defaults — no user-facing knob. Each codegraph CLI call costs
 * about 0.4 s (it reopens the index database), so the relation pass is the
 * expensive part: at most 120 calls, 4 at a time, inside a 60 s budget.
 */
export const DEFAULT_CHANGE_STRUCTURE_OPTIONS: ChangeStructureOptions = {
  maxFiles: 60,
  maxSymbolsPerFile: 6,
  maxSymbols: 120,
  maxCallersPerSymbol: 10,
  maxSitesPerFile: 8,
  maxRelationCalls: 120,
  concurrency: 4,
  timeBudgetMs: 60_000,
};

/** Kinds whose extent covers the members the index lists flat after them. */
const CONTAINER_KINDS = new Set(["class", "interface", "struct", "enum", "type_alias", "trait", "record", "component"]);
/** Kinds a container runs past on its way to its end. */
const MEMBER_KINDS = new Set(["property", "method", "variable"]);
/** Members a container already represents: kept only when they meet a hunk the container does not. */
const SHADOWED_MEMBER_KINDS = new Set(["property", "variable"]);
/** Kinds that carry no contract a caller depends on. */
const DROPPED_KINDS = new Set(["import", "export", "route"]);
/** Definitions, ranked before everything else within a file. */
const DEFINITION_KINDS = new Set(["function", "method", "class", "interface", "struct", "enum", "type_alias", "trait", "record", "component"]);

/**
 * Extents of a file's symbols at head (heuristic — the index lists symbols
 * flat, with no nesting). The default extent of a symbol runs to the line
 * before the next one; the last symbol runs to `lastLine`, the last changed
 * new-side line of the file. A container kind runs past its members to the
 * line before the next symbol that is not one, so a class and its constructor
 * both end where the class does (`GitError` 11–20, `constructor` 12–20).
 *
 * Symbols that start before line 1 are skipped rather than given an extent.
 * An extent never ends before it starts: two symbols on one line must both
 * meet a hunk on that line, where an empty `[n, n-1]` extent would meet
 * nothing.
 */
export function changedSymbolExtents(
  symbols: ReadonlyArray<{ name: string; kind: string; startLine: number }>,
  lastLine: number,
): Array<{ name: string; kind: string; startLine: number; endLine: number }> {
  // The index lists symbols in source order; the stable sort only keeps the
  // rules below well-defined for a listing that is not, so no extent is read
  // against a symbol that precedes it.
  const ordered = symbols
    .map((symbol, index) => ({ symbol, index }))
    .filter(({ symbol }) => symbol.startLine >= 1)
    .sort((a, b) => a.symbol.startLine - b.symbol.startLine || a.index - b.index)
    .map(({ symbol }) => symbol);
  return ordered.map((symbol, index) => {
    const boundary = CONTAINER_KINDS.has(symbol.kind)
      ? ordered.slice(index + 1).find((next) => !MEMBER_KINDS.has(next.kind))
      : ordered[index + 1];
    const endLine = boundary ? boundary.startLine - 1 : lastLine;
    return { name: symbol.name, kind: symbol.kind, startLine: symbol.startLine, endLine: Math.max(symbol.startLine, endLine) };
  });
}

/**
 * Run `work` over `items` through at most `concurrency` workers, dispatched in request order while `admit()` allows it. Results land in request order whatever the timing, so the map never depends on the pool. An item whose work threw, or did not settle before `deadline`, comes back `undefined`; `dispatched` is how many items started, so the caller can tell a budget cut from a failure.
 */
async function pooled<T, R>(
  items: readonly T[],
  concurrency: number,
  admit: () => boolean,
  deadline: number,
  work: (item: T) => Promise<R>,
): Promise<{ results: Array<R | undefined>; dispatched: number }> {
  const results: Array<R | undefined> = new Array(items.length).fill(undefined);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      // Checked at dispatch only: a call already in flight is left to settle,
      // and `before` below keeps it from holding the map past the deadline.
      if (Date.now() >= deadline || !admit()) return;
      const index = next++;
      try {
        results[index] = await before(deadline, work(items[index]!));
      } catch {
        results[index] = undefined;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length) || 1) }, worker));
  return { results, dispatched: next };
}

/** `work`, or `undefined` if it has not settled by `deadline`. A late result or rejection is dropped, never unhandled. */
function before<T>(deadline: number, work: Promise<T>): Promise<T | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), remaining);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

/** The changed symbols of one file: extents that meet a hunk, ranked and without the kinds that carry no contract. */
function changedSymbols(file: ChangedFile, symbols: readonly FileSymbol[]): ChangedSymbol[] {
  // A deletion-only hunk has no new-side lines, so it never extends the file.
  const lastLine = file.hunks.reduce(
    (last, hunk) => (hunk.newLineCount > 0 ? Math.max(last, hunk.newStart + hunk.newLineCount - 1) : last), 0);
  const hits = changedSymbolExtents(symbols, lastLine).map((extent, order) => ({
    extent,
    order,
    // A deletion-only hunk ([+0,0]) selects nothing: it has no head-side region to meet.
    hunkIndexes: file.hunks.flatMap((hunk, index) =>
      hunk.newLineCount > 0 && extent.startLine <= hunk.newStart + hunk.newLineCount - 1 && extent.endLine >= hunk.newStart ? [index] : []),
  })).filter((hit) => hit.hunkIndexes.length > 0);
  const containerHunks = new Set(hits.filter((hit) => CONTAINER_KINDS.has(hit.extent.kind)).flatMap((hit) => hit.hunkIndexes));
  // A property or variable is dropped when every hunk it meets is also met by a container: the container already represents that change. Methods and functions are always kept.
  const kept = hits.filter((hit) => !DROPPED_KINDS.has(hit.extent.kind)
    && (!SHADOWED_MEMBER_KINDS.has(hit.extent.kind) || hit.hunkIndexes.some((index) => !containerHunks.has(index))));
  const rank = (hit: typeof kept[number]) => (DEFINITION_KINDS.has(hit.extent.kind) ? 0 : 1);
  // Definitions first, then the symbols the change touched most, then source order.
  kept.sort((a, b) => rank(a) - rank(b) || b.hunkIndexes.length - a.hunkIndexes.length || a.order - b.order);
  return kept.map(({ extent, hunkIndexes }) => ({
    name: extent.name, kind: extent.kind, startLine: extent.startLine, endLine: extent.endLine, hunkIndexes,
  }));
}

/**
 * The structural map of `changeSet`, or null when there is none to hand out:
 * a degraded provider (no structural queries — nothing changes for those
 * runs) or no changed file in the index. Deterministic for a deterministic
 * provider and bounded by `options`; the only I/O is the provider calls, and
 * any failure among them shrinks the map instead of rejecting.
 */
export async function buildChangeStructure(
  changeSet: ChangeSet,
  codeMap: CodeMapProvider,
  options?: Partial<ChangeStructureOptions>,
): Promise<ChangeStructure | null> {
  if (!codeMap.structuralQueries) return null;
  const limits = { ...DEFAULT_CHANGE_STRUCTURE_OPTIONS, ...options };
  const deadline = Date.now() + limits.timeBudgetMs;
  let truncated = false;

  // Only files whose new side a reviewer may read: an excluded file's body never reaches a model, a deleted file has no head lines, and a hunk-less entry has no region to meet.
  const eligible = changeSet.files.filter((file) => !file.excluded && file.hunks.length > 0 && file.status !== "deleted");
  const candidates = eligible.slice(0, limits.maxFiles);
  if (candidates.length < eligible.length) truncated = true;

  // Pass 1 — each file's symbol map. `fileSymbols` is optional only because one inline bootstrap context lacks it; absent, throwing, unsolved or past the deadline all leave the file out of the map.
  const maps = await pooled(candidates, limits.concurrency, () => true, deadline, async (file): Promise<FileSymbolMap | null> => {
    const read = codeMap.fileSymbols;
    const map = read ? await read.call(codeMap, file.path) : null;
    return map && map.indexed && Array.isArray(map.symbols) ? map : null;
  });
  if (maps.dispatched < candidates.length) truncated = true;

  // `context.files` holds every indexed file, symbols or not: the map is as
  // complete as its bounds made it, and the progress line reports the ratio.
  // The overall symbol budget is spent in file order, so it is deterministic.
  let symbolsLeft = limits.maxSymbols;
  const files: StructureFile[] = [];
  maps.results.forEach((map, index) => {
    if (!map) return;
    const path = candidates[index]!.path;
    const ranked = changedSymbols(candidates[index]!, map.symbols);
    const symbols = ranked.slice(0, Math.min(limits.maxSymbolsPerFile, symbolsLeft));
    if (symbols.length < ranked.length) truncated = true;
    symbolsLeft -= symbols.length;
    files.push({ path, symbols, sites: [] });
  });
  if (files.length === 0) return null;

  // Pass 2 — callers of every changed symbol, `file` pinning a common name to its definition in this file. One claim is one call, so `maxRelationCalls` is never overshot under concurrency.
  const targets = files.flatMap((file) => file.symbols.map((symbol) => ({ file, symbol })));
  let relationCalls = 0;
  const callers = await pooled(targets, limits.concurrency, () => {
    if (relationCalls >= limits.maxRelationCalls) return false;
    relationCalls += 1;
    return true;
  }, deadline, ({ file, symbol }) => codeMap.callers(symbol.name, { file: file.path, limit: limits.maxCallersPerSymbol }));
  if (callers.dispatched < targets.length) truncated = true;

  const changedPaths = new Set(changeSet.files.map((file) => file.path));
  const seen = new Map(files.map((file) => [file, new Set<string>()]));
  callers.results.forEach((rows, index) => {
    // A failed or timed-out call is undefined; a provider answering with anything but a list is treated the same way — it contributes no site, and never throws here, outside the pool's guard.
    if (!Array.isArray(rows)) return;
    const { file, symbol } = targets[index]!;
    for (const caller of rows) {
      // A row without a file names no site a reviewer could open.
      if (!caller.filePath) continue;
      const line = caller.callLine ?? caller.startLine;
      // One site per (symbol, caller file, line), whatever order the rows arrived in.
      const key = `${symbol.name}|${caller.filePath}|${line}`;
      const sitesSeen = seen.get(file)!;
      if (sitesSeen.has(key)) continue;
      sitesSeen.add(key);
      file.sites.push({ symbol: symbol.name, name: caller.name, path: caller.filePath, line, changed: changedPaths.has(caller.filePath) });
    }
  });
  for (const file of files) {
    // Sites inside the change first: they are the change's cross-file contract. Plain code-unit order — never locale-dependent.
    file.sites.sort((a, b) => Number(b.changed) - Number(a.changed)
      || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      || a.line - b.line);
    if (file.sites.length > limits.maxSitesPerFile) {
      file.sites.length = limits.maxSitesPerFile;
      truncated = true;
    }
  }

  return {
    context: { files, truncated },
    stats: {
      files: candidates.length,
      indexedFiles: files.length,
      symbols: files.reduce((sum, file) => sum + file.symbols.length, 0),
      sites: files.reduce((sum, file) => sum + file.sites.length, 0),
      changedSites: files.reduce((sum, file) => sum + file.sites.filter((site) => site.changed).length, 0),
    },
    truncated,
  };
}
