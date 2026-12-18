import type { ChangedFile } from "../changes/change-set.js";
import type { FileChangeStatus } from "../changes/diff.js";
import { hunkChars } from "./change-coverage.js";
import type { StructureContext } from "./change-structure.js";

/**
 * ADR 0027: the deterministic slice plan of a large change. When the reviewed
 * diff is large, round 1 is one reviewer session per slice instead of one
 * general session; this module decides which files each slice owns.
 *
 * The planner is pure: it reads the reviewed files in change-set order and the
 * structural map of the change (`change-structure.ts`), and returns the same
 * plan for the same input — nothing here reads a clock, a locale or the order
 * anything arrived in. The order of the map's files and call sites is not
 * trusted: every coupling is reduced to a pair of file positions and sorted
 * before it is used.
 *
 * A slice owns whole files. What a slice's prompt actually inlines is decided
 * later by the coverage ledger, which packs the slice's undelivered hunks under
 * `SLICE_INLINE_MAX_CHARS`; what does not fit stays unread, and coverage passes
 * deliver it after the fan-out. A slice that owns an oversized file
 * (`SliceFile.oversized`) is the exception: its diff is packed under that cap
 * again and again — each part its own session, while the fan-out has a slice
 * to spare — until the file is exhausted. The supervisor does that in
 * `prepareSliceFanout`, on a planning ledger, by the pass's own packing; this
 * module only says which files are oversized.
 */

/**
 * Fan-out thresholds (ADR 0027). `SLICE_FANOUT_MIN_CHARS` is twice a coverage
 * pass's bound (ADR 0025): below it one discovery session pages the whole diff
 * in two large tool results, and the serial cost being fixed was measured on
 * changes far above it. A change also fans out with more than
 * `SLICE_FANOUT_MIN_FILES` reviewed files — from that size on, accounting for
 * the file list is a session's dominant work even when each diff is small —
 * provided it has at least `SLICE_FANOUT_MIN_FILES_CHARS` characters, so a
 * many-file change of lock files, renames or generated stubs does not fan out.
 */
export const SLICE_FANOUT_MIN_CHARS = 48_000;
export const SLICE_FANOUT_MIN_FILES = 24;
export const SLICE_FANOUT_MIN_FILES_CHARS = 12_000;

/**
 * Slice bounds. `SLICE_TARGET_CHARS` is a third above the coverage-pass bound
 * (ADR 0025), the largest inline diff a reviewer prompt had carried before
 * slices: a slice session reads its diff once, in its prompt, and spends the
 * rest of its budget on head code. The first parameter set (24,000
 * characters, 12 files) cut a 66-file, 330,000-character change into 13
 * sessions that ran four waves deep and together cost 1.8× one general
 * session's tokens; a third more per slice is fewer sessions over the same
 * diff. (The size is this module's own measure, a hunk's header and raw
 * lines; `git diff` for the same change prints 343,000 characters with its
 * file headers.) `SLICE_MAX_FILES` keeps a session's file list short enough
 * that the read check's demand — every delivered hunk's region at head —
 * stays one sitting.
 */
export const SLICE_TARGET_CHARS = 32_000;
export const SLICE_MAX_FILES = 16;

/**
 * At most this many slices: four waves at the fan-out's concurrency of four,
 * and up to 16 × 32,000 characters of inline diff, more than any change
 * measured so far.
 */
export const MAX_SLICES = 16;

/**
 * How many slice sessions run at a time: the angle fan-out's cap. A slice
 * session is self-contained — its diff is in its prompt — and the reviewer
 * phase is as long as the slowest wave, so a wider pool would shorten a large
 * change; but the limit is the provider account's, not this module's. Eight
 * were measured once on the development account and lost: run beside one
 * single-session review, eight slice sessions drew `429` (code 1302) on five
 * of their first eight sessions and starved that sibling run until it failed.
 * Four ran for fifty minutes beside a sibling arm without one retry.
 */
export const SLICE_FANOUT_CONCURRENCY = 4;

/**
 * The most diff one slice's prompt inlines: the target plus half again, so a
 * slice packed to the target is always delivered whole and only a file too
 * large for one slice — one that is a slice of its own — leaves a remainder.
 * Beside its diff a slice prompt carries the changed-file list, the
 * structural map and the process rules, so the block still stops well below
 * what single sessions accumulated on their own.
 */
export const SLICE_INLINE_MAX_CHARS = 48_000;

/** One reviewed file: its change status, and the size of its diff as the coverage ledger inlines it. */
export interface SliceFile {
  path: string;
  status: FileChangeStatus;
  /** Raw diff characters: each hunk's header plus its raw lines, one newline each. */
  chars: number;
  hunks: number;
  /** The diff is oversized (`OVERSIZED_DIFF_BYTES`, ADR 0004 Part I as amended): too large for one prompt, so the slice that owns the file is delivered in parts. */
  oversized: boolean;
}

/** One slice of the plan. */
export interface Slice {
  /** 1-based position in the plan. */
  index: number;
  /** The files this slice owns, in change-set order. */
  files: readonly SliceFile[];
  chars: number;
  hunks: number;
  /** The slice exceeds a standard bound: more than `SLICE_TARGET_CHARS` of diff, or more than `SLICE_MAX_FILES` files. */
  oversized: boolean;
}

export interface SlicePlan {
  slices: readonly Slice[];
  /** The reviewed files and their diff, as the plan was given them. */
  files: number;
  chars: number;
  hunks: number;
  /** The bounds the plan was packed under: the standard ones, or raised so that the plan fits `MAX_SLICES`. */
  charsBudget: number;
  filesBudget: number;
}

export interface SlicePlanInput {
  /** Reviewed files in change-set order: not excluded, with at least one hunk. */
  files: readonly SliceFile[];
  /** The structural map of the change, when one was built. */
  structure?: StructureContext | null;
}

/**
 * A slice of the fan-out whose review did not complete: both of its sessions failed, its turn threw before one was recorded, or its retry was not started under an exhausted budget. No session investigated it as its own; what became of its diff is `unreadHunks` to say.
 */
export interface SliceFailure {
  /** 1-based position of the slice in the plan. */
  slice: number;
  /** The files the slice owns: the files whose review is missing. */
  files: string[];
  /** The failure's message on one line, bounded. */
  error: string;
  /**
   * Hunks of these files that no session had received when the run ended
   * (dogfood F-241). Zero once coverage passes — or other sessions' reads —
   * delivered them all. Positive when a budget or the findings cap ended the
   * run before a pass could: then that part of the diff was reviewed by
   * nobody, and the text report says so rather than promising a pass that
   * never ran.
   */
  unreadHunks: number;
}

/** The files a slice plan is built from: every file the coverage ledger accounts for — not excluded, with hunks — each with the size of its diff as the ledger inlines it. */
export function sliceFilesOf(files: readonly ChangedFile[]): SliceFile[] {
  return files
    .filter((file) => !file.excluded && file.hunks.length > 0)
    .map((file) => ({
      path: file.path,
      status: file.status,
      chars: file.hunks.reduce((sum, hunk) => sum + hunkChars(hunk.header, hunk.lines), 0),
      hunks: file.hunks.length,
      oversized: file.oversized === true,
    }));
}

/** Whether a change of this size fans out (ADR 0027): more than `SLICE_FANOUT_MIN_CHARS` of diff, or more than `SLICE_FANOUT_MIN_FILES` reviewed files with at least `SLICE_FANOUT_MIN_FILES_CHARS` of diff. */
export function isLargeChange(change: { files: number; chars: number }): boolean {
  return change.chars > SLICE_FANOUT_MIN_CHARS
    || (change.files > SLICE_FANOUT_MIN_FILES && change.chars >= SLICE_FANOUT_MIN_FILES_CHARS);
}

/** The one directory segment that marks everything under it as test code. */
const TEST_DIRECTORY = "__tests__";
/** Basename prefixes marking a test file; what follows is the tested name. */
const TEST_PREFIXES = ["test-", "test_"] as const;
/** Basename suffixes marking a test file, looked for once the extension is gone; what precedes is the tested name. */
const TEST_SUFFIXES = [".test", ".spec", "_test"] as const;

/**
 * The name a file is a test of, and whether it is a test at all. `src/__tests__/pay.test.ts`, `src/pay.spec.ts`, `src/pay_test.ts`, `src/test-pay.ts` and `src/test_pay.ts` all normalize to the stem `pay`; `src/pay.ts` normalizes to `pay` as well and is not a test. Only the listed markers count, and the stem keeps its case: `Pay.ts` is not `pay.ts`. The path's segments come back with it, for the directory a test pairs in.
 */
function normalizedStem(path: string): { stem: string; directory: string; test: boolean } {
  const segments = path.split("/");
  let base = segments[segments.length - 1]!;
  let test = segments.includes(TEST_DIRECTORY);
  for (const prefix of TEST_PREFIXES) {
    if (base.startsWith(prefix)) {
      base = base.slice(prefix.length);
      test = true;
    }
  }
  // The extension is what follows the last dot, when the dot is not a leading one (`.eslintrc` has none).
  const dot = base.lastIndexOf(".");
  if (dot > 0) base = base.slice(0, dot);
  for (const suffix of TEST_SUFFIXES) {
    if (base.endsWith(suffix)) {
      base = base.slice(0, -suffix.length);
      test = true;
    }
  }
  // The directory a test pairs in ignores `__tests__`: `src/__tests__/pay.test.ts` pairs with `src/pay.ts`, not only with a source under `__tests__`.
  return { stem: base, directory: segments.slice(0, -1).filter((segment) => segment !== TEST_DIRECTORY).join("/"), test };
}

/**
 * The groups of file positions: each ascending, and the groups ordered by the change-set position of their first file. Two files share a group when they belong together and fit one standard slice together.
 *
 * Structural couplings are merged before test pairings, so when both cannot hold, a changed symbol stays with its changed call sites and its test goes to another slice: the cross-file contract is where a change is most often broken (ADR 0026), and every slice still receives the whole map naming the other pair.
 */
function groupFiles(files: readonly SliceFile[], structure: StructureContext | null | undefined): number[][] {
  const parent = files.map((_file, index) => index);
  const chars = files.map((file) => file.chars);
  const count = files.map(() => 1);
  const rootOf = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  // Two groups merge only while the result fits one standard slice. Past that the pair stays split, and no group can ever be too large for a slice by merging.
  const union = (a: number, b: number): void => {
    const left = rootOf(a);
    const right = rootOf(b);
    if (left === right || chars[left]! + chars[right]! > SLICE_TARGET_CHARS || count[left]! + count[right]! > SLICE_MAX_FILES) return;
    // The lower position becomes the root, so a group's root is its first file in change-set order.
    const [root, other] = left < right ? [left, right] : [right, left];
    parent[other] = root;
    chars[root] = chars[root]! + chars[other]!;
    count[root] = count[root]! + count[other]!;
  };

  const position = new Map(files.map((file, index) => [file.path, index] as const));
  const pair = (a: number, b: number): [number, number] => (a < b ? [a, b] : [b, a]);
  // Position pairs without duplicates, in plain numeric order: one set of pairs always merges in one sequence, whatever order it was collected in.
  const canonical = (pairs: readonly (readonly [number, number])[]): Array<[number, number]> =>
    [...new Map(pairs.map(([a, b]) => [a * files.length + b, [a, b] as [number, number]])).values()]
      .sort((x, y) => x[0] - y[0] || x[1] - y[1]);

  // Structural coupling: a file defines a changed symbol, and a call site of that symbol changed in another reviewed file.
  const structural: Array<[number, number]> = [];
  for (const file of structure?.files ?? []) {
    const definition = position.get(file.path);
    if (definition === undefined) continue;
    for (const site of file.sites) {
      if (!site.changed || site.path === file.path) continue;
      const caller = position.get(site.path);
      if (caller !== undefined) structural.push(pair(definition, caller));
    }
  }

  // Test and source: a test file joins the reviewed source with the same stem — the one in its own directory when there is one, otherwise the first in change-set order.
  const stems = files.map((file) => normalizedStem(file.path));
  const sources = new Map<string, number[]>();
  stems.forEach(({ stem, test }, index) => {
    if (!test && stem !== "") sources.set(stem, [...(sources.get(stem) ?? []), index]);
  });
  const tests: Array<[number, number]> = [];
  stems.forEach(({ stem, directory, test }, index) => {
    if (!test || stem === "") return;
    const candidates = sources.get(stem);
    if (!candidates) return;
    tests.push(pair(index, candidates.find((candidate) => stems[candidate]!.directory === directory) ?? candidates[0]!));
  });

  for (const [a, b] of [...canonical(structural), ...canonical(tests)]) union(a, b);

  const groups = new Map<number, number[]>();
  files.forEach((_file, index) => {
    const root = rootOf(index);
    groups.set(root, [...(groups.get(root) ?? []), index]);
  });
  // Sorting by root states the change-set order of the groups instead of relying on map insertion order.
  return [...groups.entries()].sort(([a], [b]) => a - b).map(([, members]) => members);
}

/** A slice while it is being packed: its file list is still being written. */
interface PackedSlice {
  files: SliceFile[];
  chars: number;
  hunks: number;
}

/**
 * Pack the groups, in change-set order, into slices: a group joins the open slice while the slice stays within both bounds, and otherwise opens the next one. A group too large for a bound is alone in its slice, and the group after it opens the next.
 */
function packGroups(files: readonly SliceFile[], groups: readonly (readonly number[])[], chars: number, maxFiles: number): PackedSlice[] {
  const slices: PackedSlice[] = [];
  let open: PackedSlice | null = null;
  const close = (): void => {
    if (open) slices.push(open);
    open = null;
  };
  for (const group of groups) {
    const groupChars = group.reduce((sum, index) => sum + files[index]!.chars, 0);
    if (open && (open.chars + groupChars > chars || open.files.length + group.length > maxFiles)) close();
    open ??= { files: [], chars: 0, hunks: 0 };
    open.files.push(...group.map((index) => files[index]!));
    open.chars += groupChars;
    open.hunks += group.reduce((sum, index) => sum + files[index]!.hunks, 0);
  }
  close();
  // A slice lists the files it owns in change-set order, whatever order packing joined its groups in.
  const position = new Map(files.map((file, index) => [file.path, index]));
  for (const slice of slices) slice.files.sort((a, b) => position.get(a.path)! - position.get(b.path)!);
  return slices;
}

/**
 * The smallest character budget from `from` upward that packs into at most `MAX_SLICES` slices under the file cap in force, or null when no budget can: with the whole diff allowed in one slice the file cap alone decides, and it decides against. The slice count never grows with the budget — each slice reaches at least as far — so halving the range finds the smallest budget that fits.
 */
function smallestFittingChars(files: readonly SliceFile[], groups: readonly (readonly number[])[], from: number, totalChars: number, maxFiles: number): number | null {
  let low = from;
  let high = Math.max(totalChars, from);
  if (packGroups(files, groups, high, maxFiles).length > MAX_SLICES) return null;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (packGroups(files, groups, middle, maxFiles).length <= MAX_SLICES) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * The plan for `input`. Files that belong together share a slice while they fit one — a file and the changed call sites of the symbols it defines, a test file and the source it tests — and the groups are packed in change-set order, so path order keeps a directory's files together. When that needs more than `MAX_SLICES` slices, the per-slice character budget rises to `ceil(total / MAX_SLICES)` and the groups are packed again. Sequential packing leaves slices partly empty, so if that still needs too many slices, the budget grows to the smallest one that fits; the file cap grows, one file at a time, only when no character budget can fit the files.
 */
export function planSlices(input: SlicePlanInput): SlicePlan {
  const files = input.files;
  const totalChars = files.reduce((sum, file) => sum + file.chars, 0);
  const groups = groupFiles(files, input.structure);
  let charsBudget = SLICE_TARGET_CHARS;
  let filesBudget = SLICE_MAX_FILES;
  let packed = packGroups(files, groups, charsBudget, filesBudget);
  if (packed.length > MAX_SLICES) {
    charsBudget = Math.max(charsBudget, Math.ceil(totalChars / MAX_SLICES));
    packed = packGroups(files, groups, charsBudget, filesBudget);
    while (packed.length > MAX_SLICES) {
      const smallest = smallestFittingChars(files, groups, charsBudget, totalChars, filesBudget);
      if (smallest === null) filesBudget += 1;
      else charsBudget = smallest;
      packed = packGroups(files, groups, charsBudget, filesBudget);
    }
  }
  return {
    slices: packed.map((slice, index) => ({
      index: index + 1,
      files: slice.files,
      chars: slice.chars,
      hunks: slice.hunks,
      oversized: slice.chars > SLICE_TARGET_CHARS || slice.files.length > SLICE_MAX_FILES,
    })),
    files: files.length,
    chars: totalChars,
    hunks: files.reduce((sum, file) => sum + file.hunks, 0),
    charsBudget,
    filesBudget,
  };
}
