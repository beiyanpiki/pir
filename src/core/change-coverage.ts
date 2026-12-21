import type { ChangeSet } from "../changes/change-set.js";
import type { DiffHunk } from "../changes/diff.js";

/**
 * Change-mode coverage ledger (stage 1 — observational; ADR 0003 §2).
 *
 * The denominator is the reviewed diff: every hunk of every changed file.
 * A hunk counts as covered when its content reached a reviewer session
 * through one of three deliberate channels:
 *
 * 1. Raw diff lines returned by `get_change` (`recordHunk`): paged
 *    explicitly with `path` + `hunkIndex`, or inlined whole by a listing —
 *    the file overview or the hunk-index listing (#180; dogfood F-229).
 * 2. A head-revision `read_code` window intersecting the hunk's new-side
 *    interval (`recordRead`).
 * 3. A coverage pass (ADR 0025): the supervisor inlines the hunk's raw
 *    lines in a reviewer session's prompt, and they are recorded through
 *    `recordHunk` the moment that session was prompted — they are the same
 *    lines a `get_change` page would have returned. A hunk larger than one
 *    pass is continued across passes at line granularity and counts as
 *    covered only once its last lines land. A slice session of a large
 *    change (ADR 0027) receives its files' diff the same way.
 *
 * Every hunk of a diff delivered in parts to parallel sessions — an
 * oversized diff (ADR 0004 Part I as amended) — is covered by delivery
 * alone (`markDeliveryOnly`): channel 2 is a hunk's rule, and there a part's
 * session reads no more than its own part.
 *
 * Body-less listings (file labels, bare hunk headers, omitted notices) and
 * mechanically collected candidate evidence are deliberately not reads: an
 * account of "did the reviewer read the change" must not be padded by
 * navigation or tooling side effects.
 *
 * Deleted-side hunks have no head-side interval ([+0,0] headers): they count
 * toward the totals and are coverable only through a raw-lines channel — a
 * `get_change` page or a coverage pass. Renames are accounted under their
 * new path.
 */

export interface ChangeCoverageCounts {
  hunksTotal: number;
  hunksCovered: number;
  filesTotal: number;
  filesCovered: number;
}

export interface ChangeCoverageFile {
  path: string;
  covered: number;
  total: number;
}

export interface ChangeCoverageSummary extends ChangeCoverageCounts {
  files: ChangeCoverageFile[];
}

/** One hunk's part a coverage pass delivers: its header and a contiguous run of its raw diff lines — the whole hunk, a leading slice, or the continuation of a hunk an earlier pass started. */
export interface CoveragePassHunk {
  path: string;
  hunkIndex: number;
  header: string;
  /** The raw lines delivered in this pass: the hunk's from `offset` on, unless `remainingLines` is positive. */
  lines: string[];
  /**
   * Raw lines of the hunk later passes deliver: what this pass left of the
   * run it delivers, and the lines of the hunk's other undelivered runs.
   * Zero once nothing of the hunk is left for a pass.
   */
  remainingLines: number;
  /** Raw lines of this hunk earlier passes already delivered (zero when this pass starts at the hunk's first line). */
  offset: number;
  /**
   * The new-side interval at head of the lines this pass delivers — the
   * region its session must read for them (ADR 0025, amended 2026-12-18):
   * the hunk's own interval when they are the whole hunk, otherwise the run
   * of new-side lines from the first to the last added line it delivers.
   * Zero new lines when the delivered part holds no added line —
   * deletion-only, or context alone.
   */
  newStart: number;
  newLineCount: number;
  /**
   * Raw lines at the hunk's end that sessions received already — the parts
   * after one whose sessions failed — when they follow this delivery's run;
   * zero when the run reaches the hunk's end, or when another run still to
   * deliver lies in between.
   */
  deliveredAfter: number;
  /** The hunk's diff reached sessions in the parts of an oversized diff (`markDeliveryOnly`): what precedes this delivery reached slice sessions, not only earlier passes. */
  deliveredInParts?: true;
}

/** One coverage pass's delivery: a bounded run of unread hunks, plus the ledger counts that frame it. */
export interface CoveragePassChunk {
  /** Unread hunks in change-set file order, then hunk index. */
  hunks: CoveragePassHunk[];
  hunksTotal: number;
  filesTotal: number;
  /** Unread hunks before this pass is prompted, and once it has been. */
  unreadBefore: number;
  unreadAfter: number;
}

/**
 * Coverage pass bounds (ADR 0025). `COVERAGE_PASS_MAX_CHARS` is the raw
 * diff one pass may inline into a prompt: the same bound the summarize
 * prompt puts on its inline diff (`SUMMARIZE_DIFF_CHARS`) and the review
 * tools put on one output, so a pass costs about one large tool result.
 * `COVERAGE_PASS_MAX_HUNKS` caps the hunk count as well, so many tiny
 * hunks cannot crowd the prompt either.
 */
export const COVERAGE_PASS_MAX_CHARS = 24_000;
export const COVERAGE_PASS_MAX_HUNKS = 40;

/** New-side line interval of one hunk, inclusive; null = no head-side lines. */
interface HunkRegion {
  start: number;
  end: number;
}

interface ReadRange {
  start: number;
  /** Null = open-ended (reads to end of file). */
  end: number | null;
}

/** The per-file detail list in `summary()` is capped; counts never are. */
const MAX_SUMMARY_FILES = 200;

/**
 * The mutable state of one change-coverage ledger (`ChangeCoverage.exportState`),
 * as a run checkpoint carries it. Hunk keys join a path and a hunk index with
 * a NUL, exactly as the ledger keys them.
 */
export interface ChangeCoverageSnapshot {
  /** Hunks a session paged or was handed whole. */
  paged: string[];
  /** Per hunk delivered only in part: the half-open raw-line intervals that reached a session. */
  delivered: Array<[string, Array<[number, number]>]>;
  /** Hunks of a diff delivered in parts: covered by delivery alone. */
  deliveryOnly: string[];
  /** Head read windows per path; an open-ended read has `end: null`. */
  reads: Array<[string, Array<{ start: number; end: number | null }>]>;
}

export class ChangeCoverage {
  private readonly regions = new Map<string, Array<HunkRegion | null>>();
  /** Raw hunks per accounted file, in change-set order — what a coverage pass delivers. */
  private readonly bodies = new Map<string, readonly DiffHunk[]>();
  private readonly paged = new Set<string>();
  /**
   * Raw lines of a hunk that completing sessions received, per hunk delivered
   * only in part: half-open intervals of its raw lines, disjoint and in
   * order. A whole hunk needs no entry here.
   */
  private readonly delivered = new Map<string, Array<[number, number]>>();
  /** Hunks of a diff delivered in parts to parallel sessions: covered by delivery alone (ADR 0004 Part I as amended). */
  private readonly deliveryOnly = new Set<string>();
  private readonly reads = new Map<string, ReadRange[]>();

  constructor(changeSet: ChangeSet) {
    for (const file of changeSet.files) {
      // Files without hunks (binary, pure rename, change-filter-excluded)
      // have nothing observable to account for; including them would make
      // full coverage unreachable.
      if (file.hunks.length === 0) continue;
      this.regions.set(
        file.path,
        file.hunks.map((hunk) =>
          hunk.newLineCount > 0 ? { start: hunk.newStart, end: hunk.newStart + hunk.newLineCount - 1 } : null,
        ),
      );
      // A pass never inlines an excluded file's body. The change-mode filter
      // already emptied its hunks; recording that here too keeps the ledger
      // itself unable to deliver one, whatever change set it is handed.
      if (!file.excluded) this.bodies.set(file.path, file.hunks);
    }
  }

  /**
   * Raw diff lines of one hunk reached a session. Without `lines` the hunk
   * is whole: a `get_change` page or a listing that inlines it covers a hunk
   * exactly as before. With `lines`, a prompt delivered that many of the
   * hunk's raw lines starting `offset` lines into it — a coverage pass's
   * leading part of a hunk too large for one pass (ADR 0025), or one part of
   * a diff delivered in parts (ADR 0004 Part I as amended) — and the hunk is
   * covered only once every one of its lines has landed.
   *
   * A delivery is placed where it lies in the hunk, never merely counted.
   * Passes continue one another, but the parts of one hunk reach their
   * sessions in parallel: they settle in any order, and one that fails leaves
   * a gap between the parts that did — a gap a count would skip over.
   */
  recordHunk(path: string, hunkIndex: number, lines?: number, offset = 0): void {
    const regions = this.regions.get(path);
    if (!regions || hunkIndex < 0 || hunkIndex >= regions.length) return;
    const key = `${path}\u0000${hunkIndex}`;
    const total = this.bodies.get(path)?.[hunkIndex]?.lines.length ?? 0;
    if (lines === undefined || (offset <= 0 && lines >= total)) {
      this.paged.add(key);
      return;
    }
    this.delivered.set(key, mergedIntervals([...(this.delivered.get(key) ?? []), [Math.max(offset, 0), Math.min(offset + lines, total)]]));
  }

  /**
   * The hunk belongs to a diff delivered in parts to parallel sessions (ADR
   * 0004 Part I as amended). From then on it is covered by delivery alone: a
   * read of it is some part's session reading its own part, which is no
   * review of a failed part's lines, nor of a remainder no slice was spare
   * for. Those are the passes' to deliver, whatever was read — by the
   * failed sessions themselves no less than by their siblings.
   */
  markDeliveryOnly(path: string, hunkIndex: number): void {
    const regions = this.regions.get(path);
    if (!regions || hunkIndex < 0 || hunkIndex >= regions.length) return;
    this.deliveryOnly.add(`${path}\u0000${hunkIndex}`);
  }

  /** Head-revision `read_code` window; intersections mark hunks covered. */
  recordRead(path: string, range: { startLine: number; endLine: number | null }): void {
    if (!this.regions.has(path)) return;
    const list = this.reads.get(path) ?? [];
    list.push({ start: range.startLine, end: range.endLine });
    this.reads.set(path, list);
  }

  counts(): ChangeCoverageCounts {
    let hunksTotal = 0;
    let hunksCovered = 0;
    let filesTotal = 0;
    let filesCovered = 0;
    for (const [path, regions] of this.regions) {
      let covered = 0;
      for (let index = 0; index < regions.length; index++) {
        hunksTotal += 1;
        if (this.isCovered(path, index)) covered += 1;
      }
      hunksCovered += covered;
      filesTotal += 1;
      if (covered === regions.length) filesCovered += 1;
    }
    return { hunksTotal, hunksCovered, filesTotal, filesCovered };
  }

  summary(): ChangeCoverageSummary {
    const files: ChangeCoverageFile[] = [];
    for (const [path, regions] of this.regions) {
      if (files.length >= MAX_SUMMARY_FILES) break;
      const covered = regions.reduce((sum, _region, index) => sum + (this.isCovered(path, index) ? 1 : 0), 0);
      files.push({ path, covered, total: regions.length });
    }
    return { ...this.counts(), files };
  }

  /**
   * Uncovered hunks in file order, up to `limit`. The run loop no longer
   * reads this list — coverage passes plan through `nextCoveragePass`
   * (ADR 0025) — but it stays the plain listing over the same ledger.
   */
  unreadHunks(limit: number): Array<{ path: string; hunkIndex: number }> {
    const out: Array<{ path: string; hunkIndex: number }> = [];
    for (const [path, regions] of this.regions) {
      for (let index = 0; index < regions.length; index++) {
        if (this.isCovered(path, index)) continue;
        if (out.length >= limit) return out;
        out.push({ path, hunkIndex: index });
      }
    }
    return out;
  }

  /**
   * Plan the next coverage pass (ADR 0025): the unread hunks one fresh
   * reviewer session receives inlined. Hunks are walked in change-set file
   * order, then hunk index, and packed while the chunk stays within
   * `maxHunks` hunks and `maxChars` characters (each part sized as the
   * hunk's header plus the raw lines it delivers). A part that does not fit
   * a non-empty chunk opens the next pass, so a pass is always a prefix of
   * what is undelivered and the session is never told to read ahead.
   *
   * A hunk too large for one pass is continued at line granularity: the
   * first pass delivers the longest leading slice of whole lines that fits,
   * and each later pass resumes at the first line still undelivered — the
   * remainder whole when it fits, otherwise its own leading slice. A hunk
   * delivered in parts resumes the same way, and stops where the next
   * delivered part begins: a pass delivers the lines of the part whose
   * sessions failed, and no other part's.
   *
   * The first undelivered part is always taken even when it alone exceeds
   * `maxChars`, so every pass makes progress (a new hunk, or at least one
   * further line) and the passes end. Planning touches nothing: delivered
   * lines count only once `recordHunk` replays them from the session that
   * received them. Null when nothing is undelivered.
   *
   * A part's `newStart`/`newLineCount` is the head region of the lines it
   * delivers (`deliveredRegion`), so a hunk continued across deliveries asks
   * every session for what that session received, not for the whole hunk.
   *
   * `paths` narrows the walk to the given files — the delivery of one slice
   * of a large change (ADR 0027), which is packed by exactly these rules, only
   * over the files that slice owns. Every other file's hunks are skipped as if
   * they were not there: they belong to other slices, and are delivered by
   * their sessions or by later passes. The chunk's ledger counts
   * (`hunksTotal`, `filesTotal`, `unreadBefore`, `unreadAfter`) describe the
   * whole ledger as they do without a filter; a slice's own numbers come from
   * the chunk's `hunks`.
   */
  nextCoveragePass(options: { maxChars: number; maxHunks: number; paths?: ReadonlySet<string> }): CoveragePassChunk | null {
    const counts = this.counts();
    const unreadBefore = counts.hunksTotal - counts.hunksCovered;
    if (unreadBefore === 0) return null;
    const hunks: CoveragePassHunk[] = [];
    let used = 0;
    const chunk = (): CoveragePassChunk => ({
      hunks, hunksTotal: counts.hunksTotal, filesTotal: counts.filesTotal,
      unreadBefore,
      // A hunk this pass only continues is still unread once the pass was prompted — as is one of whose other runs something is still undelivered.
      unreadAfter: unreadBefore - hunks.filter((hunk) => hunk.remainingLines === 0).length,
    });
    for (const [path, bodies] of this.bodies) {
      if (options.paths && !options.paths.has(path)) continue;
      for (let hunkIndex = 0; hunkIndex < bodies.length; hunkIndex++) {
        if (this.isCovered(path, hunkIndex)) continue;
        const hunk = bodies[hunkIndex]!;
        const total = hunk.lines.length;
        // The hunk's first undelivered run: from its first line no session received to the next one some did — a remainder, or the lines of a part whose sessions failed.
        const key = `${path}\u0000${hunkIndex}`;
        const runs = this.undelivered(key, total);
        const [[from, until] = [0, total]] = runs;
        const pending = hunk.lines.slice(from, until);
        const size = hunkChars(hunk.header, pending);
        // A non-empty chunk stops at the first part it cannot take: the hunk
        // cap, the character bound, or both. The next pass opens with it.
        if (hunks.length > 0 && (hunks.length >= options.maxHunks || used + size > options.maxChars)) return chunk();
        const fits = used + size <= options.maxChars;
        const lines = fits ? pending : leadingSlice(hunk, pending, options.maxChars);
        // Delivered lines the run does not reach lie after it only when they run to the hunk's end; between the two there may be another run still to deliver.
        const tail = this.delivered.get(key)?.at(-1);
        const deliveredAfter = tail && tail[1] === total ? total - tail[0] : 0;
        // Later passes deliver the rest of this run and every other undelivered run of the hunk.
        const remainingLines = runs.reduce((sum, [start, end], index) => sum + (end - start - (index === 0 ? lines.length : 0)), 0);
        const region = deliveredRegion(hunk, from, lines);
        hunks.push({ path, hunkIndex, header: hunk.header, lines, remainingLines, offset: from, newStart: region.newStart, newLineCount: region.newLineCount, deliveredAfter, ...(this.deliveryOnly.has(key) ? { deliveredInParts: true as const } : {}) });
        used += hunkChars(hunk.header, lines);
      }
    }
    return hunks.length > 0 ? chunk() : null;
  }

  /**
   * The ledger's mutable state, for a run checkpoint: what was paged, which
   * raw lines of which hunk reached a session, which hunks a split diff
   * covers by delivery alone, and every head read window. `regions` and
   * `bodies` are left out on purpose — the change set rebuilds them.
   */
  exportState(): ChangeCoverageSnapshot {
    return {
      paged: [...this.paged],
      delivered: [...this.delivered].map(([key, intervals]) => [key, intervals.map((interval) => [interval[0], interval[1]] as [number, number])]),
      deliveryOnly: [...this.deliveryOnly],
      reads: [...this.reads].map(([path, ranges]) => [path, ranges.map((range) => ({ start: range.start, end: range.end }))]),
    };
  }

  /** A ledger over `changeSet` carrying exactly the state `exportState` recorded — the ledger a resumed run continues. */
  static restore(changeSet: ChangeSet, snapshot: ChangeCoverageSnapshot): ChangeCoverage {
    const coverage = new ChangeCoverage(changeSet);
    for (const key of snapshot.paged) coverage.paged.add(key);
    for (const [key, intervals] of snapshot.delivered) coverage.delivered.set(key, intervals.map(([start, end]) => [start, end]));
    for (const key of snapshot.deliveryOnly) coverage.deliveryOnly.add(key);
    for (const [path, ranges] of snapshot.reads) coverage.reads.set(path, ranges.map((range) => ({ start: range.start, end: range.end })));
    return coverage;
  }

  /** A hunk's raw lines no completing session received: maximal intervals, in order. */
  private undelivered(key: string, total: number): Array<[number, number]> {
    const runs: Array<[number, number]> = [];
    let cursor = 0;
    for (const [start, end] of this.delivered.get(key) ?? []) {
      if (start > cursor) runs.push([cursor, start]);
      cursor = Math.max(cursor, end);
    }
    if (cursor < total) runs.push([cursor, total]);
    return runs;
  }

  private isCovered(path: string, index: number): boolean {
    const key = `${path}\u0000${index}`;
    if (this.paged.has(key)) return true;
    // Checked before the head-region test: a deletion-only hunk has no region, yet its raw lines still arrive slice by slice.
    const total = this.bodies.get(path)?.[index]?.lines.length ?? 0;
    if (total > 0 && this.undelivered(key, total).length === 0) return true;
    const region = this.regions.get(path)![index];
    if (!region) return false;
    if (this.deliveryOnly.has(key)) return false;
    return (this.reads.get(path) ?? []).some((read) => intersects(read, region));
  }
}

/** Half-open intervals with the overlapping and touching ones merged, in order. */
function mergedIntervals(intervals: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of [...intervals].sort((left, right) => left[0] - right[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** Characters one delivered part occupies in the prompt: the hunk's header and each raw line, one newline each. The slice planner measures a file's diff with the same rule (ADR 0027), so its thresholds mean exactly what an inlined block would carry. */
export function hunkChars(header: string, lines: readonly string[]): number {
  return header.length + lines.reduce((sum, line) => sum + line.length + 1, 0);
}

/**
 * The new-side interval at head of the raw lines a delivery carries: the
 * hunk's own when they are all of it, otherwise the run of new-side lines
 * from the first to the last added line among the delivered ones — context
 * lines delivered between two added lines are inside it, because they are
 * new-side lines too. This is what a session must read for what it received
 * (ADR 0025, amended 2026-12-18). It was the hunk's whole interval whatever
 * the part, so a hunk continued across passes asked each of them to read the
 * whole hunk at head — the same lines once per pass — and a large new file,
 * which is one hunk, made every session that received a slice of it read the
 * file entire. A part that carries no added line — removed and context lines
 * alone — has no region to read.
 */
function deliveredRegion(hunk: DiffHunk, offset: number, lines: readonly string[]): { newStart: number; newLineCount: number } {
  if (offset === 0 && lines.length >= hunk.lines.length) return { newStart: hunk.newStart, newLineCount: hunk.newLineCount };
  // The new-side cursor, as `addedLineNumbers` walks it: added and context lines advance it, removed ones do not.
  let cursor = hunk.newStart;
  let first = 0;
  let last = 0;
  for (let index = 0; index < Math.min(offset + lines.length, hunk.lines.length); index++) {
    const line = hunk.lines[index]!;
    if (line.startsWith("+")) {
      if (index >= offset) {
        if (first === 0) first = cursor;
        last = cursor;
      }
      cursor += 1;
    } else if (line.startsWith(" ")) {
      cursor += 1;
    }
  }
  return first === 0 ? { newStart: hunk.newStart, newLineCount: 0 } : { newStart: first, newLineCount: last - first + 1 };
}

/** Closes a line that was cut to the pass bound, so the prefix never passes for the whole line. */
const TRUNCATED_LINE_MARK = " …[line truncated]";

/**
 * The leading slice of the lines a pass could not take whole: as many whole
 * raw lines as fit in `maxChars` beside the header. When not even the first
 * line fits, that line is still delivered — cut to `maxChars` characters
 * and visibly marked — because a pass must make progress. Line granularity
 * is the ledger's unit too: the cut line counts as delivered, and only a
 * line longer than the whole bound leaves anything unsaid.
 */
function leadingSlice(hunk: Pick<DiffHunk, "header">, pending: readonly string[], maxChars: number): string[] {
  const lines: string[] = [];
  let used = hunk.header.length;
  for (const line of pending) {
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  const first = pending[0];
  if (lines.length === 0 && first !== undefined) {
    lines.push(first.length <= maxChars ? first : `${first.slice(0, Math.max(0, maxChars - TRUNCATED_LINE_MARK.length))}${TRUNCATED_LINE_MARK}`);
  }
  return lines;
}

/** Whether a read window and a new-side interval share a line; an open-ended read runs to the end of the file. */
function intersects(read: ReadRange, region: HunkRegion): boolean {
  return region.start <= (read.end ?? Number.POSITIVE_INFINITY) && region.end >= read.start;
}

/**
 * Pure: the distinct paths of `hunks` (those with new-side lines) that no
 * head read window intersects — a coverage pass's completion check (ADR
 * 0025). Paths come out in first-mention order. A hunk with no new-side
 * lines (deletion-only, a `+0,0` header) has no head region to read and is
 * exempt.
 */
export function hunksUncoveredByReads(
  hunks: ReadonlyArray<{ path: string; newStart: number; newLineCount: number }>,
  reads: ReadonlyArray<{ path: string; range: { startLine: number; endLine: number | null } }>,
): string[] {
  const uncovered: string[] = [];
  for (const hunk of hunks) {
    if (hunk.newLineCount <= 0 || uncovered.includes(hunk.path)) continue;
    const region: HunkRegion = { start: hunk.newStart, end: hunk.newStart + hunk.newLineCount - 1 };
    const read = reads.some((entry) => entry.path === hunk.path && intersects({ start: entry.range.startLine, end: entry.range.endLine }, region));
    if (!read) uncovered.push(hunk.path);
  }
  return uncovered;
}
