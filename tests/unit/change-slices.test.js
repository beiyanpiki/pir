import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isLargeChange,
  MAX_SLICES,
  planSlices,
  SLICE_FANOUT_MIN_CHARS,
  SLICE_FANOUT_MIN_FILES,
  SLICE_FANOUT_MIN_FILES_CHARS,
  SLICE_INLINE_MAX_CHARS,
  SLICE_MAX_FILES,
  SLICE_FANOUT_CONCURRENCY,
  SLICE_TARGET_CHARS,
  sliceFilesOf,
} from "../../dist/core/change-slices.js";
import { COVERAGE_PASS_MAX_CHARS } from "../../dist/core/change-coverage.js";

/**
 * Model-free coverage of the slice planner (ADR 0027): the fan-out threshold,
 * the grouping of files that belong together, sequential packing in
 * change-set order, the oversized and the 16-slice rules, and determinism.
 * What a slice's prompt actually inlines is the coverage ledger's packing,
 * covered in tests/unit/change-coverage.test.js.
 */

const file = (path, chars, hunks = 1, status = "modified") => ({ path, status, chars, hunks });
const plan = (files, structure) => planSlices({ files, ...(structure === undefined ? {} : { structure }) });
/** A file that fills half a slice's character bound: two make one slice exactly, so nothing else can join them and the packing cannot hide a pairing. */
const PAIR = SLICE_TARGET_CHARS / 2;
/** Each slice as the paths of its files, in order. */
const paths = (slices) => slices.slices.map((slice) => slice.files.map((entry) => entry.path));
/** Every file exactly once, in change-set order. */
const flattened = (slices) => slices.slices.flatMap((slice) => slice.files.map((entry) => entry.path));

/** A structural map entry: the file's changed symbols (names are all the planner reads of them) and the call sites of those symbols. */
const entry = (path, sites, symbols = [{ name: "run", kind: "function", startLine: 1, endLine: 2, hunkIndexes: [0] }]) => ({ path, symbols, sites });
/** A call site of `symbol` in `path`; `changed` says the caller's file is part of the change. */
const site = (symbol, path, changed = true) => ({ symbol, name: "caller", path, line: 1, changed });
const map = (...files) => ({ files, truncated: false });

/** `count` files of `chars` diff characters each, named `dir/file-<i>.ts` in change-set order. */
function row(count, chars, dir = "src", pad = 3) {
  return Array.from({ length: count }, (_, index) => file(`${dir}/file-${String(index).padStart(pad, "0")}.ts`, chars, 2));
}

// ---------------------------------------------------------------------------
// The fan-out threshold
// ---------------------------------------------------------------------------

test("isLargeChange: fans out above the character threshold, or past the file threshold with enough characters", () => {
  const { MIN_CHARS, MIN_FILES, MIN_FILES_CHARS } = { MIN_CHARS: SLICE_FANOUT_MIN_CHARS, MIN_FILES: SLICE_FANOUT_MIN_FILES, MIN_FILES_CHARS: SLICE_FANOUT_MIN_FILES_CHARS };
  assert.deepEqual([MIN_CHARS, MIN_FILES, MIN_FILES_CHARS], [48_000, 24, 12_000]);
  // Characters alone: strictly more than the threshold.
  assert.equal(isLargeChange({ files: 3, chars: MIN_CHARS }), false, "exactly the threshold is not large");
  assert.equal(isLargeChange({ files: 3, chars: MIN_CHARS + 1 }), true);
  // Files alone are not enough: a trivial many-file change stays one session.
  assert.equal(isLargeChange({ files: MIN_FILES, chars: MIN_FILES_CHARS }), false, "exactly the file threshold is not large");
  assert.equal(isLargeChange({ files: MIN_FILES + 1, chars: MIN_FILES_CHARS - 1 }), false, "many files, but almost no diff");
  assert.equal(isLargeChange({ files: MIN_FILES + 1, chars: MIN_FILES_CHARS }), true, "at least the character floor");
  // Either rule on its own.
  assert.equal(isLargeChange({ files: 2, chars: MIN_CHARS * 2 }), true);
  assert.equal(isLargeChange({ files: 200, chars: MIN_FILES_CHARS * 10 }), true);
  assert.equal(isLargeChange({ files: 0, chars: 0 }), false);
});

test("sliceFilesOf: only reviewed files — not excluded, with hunks — each sized as the ledger inlines it, and marked when its diff is oversized", () => {
  const files = sliceFilesOf([
    { path: "src/a.ts", status: "modified", hunks: [{ header: "@@ -1,2 +1,3 @@", lines: [" ctx", "+added"] }, { header: "@@ -20 +21 @@", lines: ["-gone"] }] },
    { path: "src/binary.png", status: "added", hunks: [] },
    { path: ".env", status: "modified", excluded: true, excludedReason: "secret path", hunks: [{ header: "@@ -1 +1 @@", lines: ["+SECRET"] }] },
    { path: "src/renamed.ts", status: "renamed", oldPath: "src/old.ts", hunks: [] },
    { path: "src/gone.ts", status: "deleted", hunks: [{ header: "@@ -1,2 +0,0 @@", lines: ["-a", "-b"] }] },
    { path: "src/large.ts", status: "modified", oversized: true, hunks: [{ header: "@@ -1 +1 @@", lines: ["+big"] }] },
  ]);
  // A hunk is its header plus each raw line and one newline a line: what an inlined block would carry.
  const chars = (header, lines) => header.length + lines.reduce((sum, line) => sum + line.length + 1, 0);
  assert.deepEqual(files, [
    { path: "src/a.ts", status: "modified", chars: chars("@@ -1,2 +1,3 @@", [" ctx", "+added"]) + chars("@@ -20 +21 @@", ["-gone"]), hunks: 2, oversized: false },
    { path: "src/gone.ts", status: "deleted", chars: chars("@@ -1,2 +0,0 @@", ["-a", "-b"]), hunks: 1, oversized: false },
    // The mark is the change-mode filter's and only that: the planner does not decide what is oversized.
    { path: "src/large.ts", status: "modified", chars: chars("@@ -1 +1 @@", ["+big"]), hunks: 1, oversized: true },
  ]);
});

test("the parameter set: a slice targets 32,000 characters and 16 files, inlines at most 48,000, and four sessions run at a time", () => {
  assert.deepEqual([SLICE_TARGET_CHARS, SLICE_MAX_FILES, SLICE_INLINE_MAX_CHARS, SLICE_FANOUT_CONCURRENCY, MAX_SLICES], [32_000, 16, 48_000, 4, 16]);
  assert.ok(COVERAGE_PASS_MAX_CHARS < SLICE_TARGET_CHARS, "a slice packs more than one coverage pass delivers: a session reads its diff once, in its prompt");
  assert.ok(SLICE_TARGET_CHARS < SLICE_INLINE_MAX_CHARS, "target < inline cap, so a slice packed to the target is always delivered whole");
  assert.ok(SLICE_INLINE_MAX_CHARS <= SLICE_FANOUT_MIN_CHARS, "inline cap ≤ fan-out threshold");
  // Four is the angle fan-out's cap and the account's measured limit, not a target: eight drew 429s beside a sibling run (ADR 0027).
  assert.equal(SLICE_FANOUT_CONCURRENCY, 4);
});

// ---------------------------------------------------------------------------
// Packing in change-set order
// ---------------------------------------------------------------------------

test("planSlices: a small change is one slice holding every file in change-set order, under the standard bounds", () => {
  const files = row(5, 3000);
  const slices = plan(files);
  assert.deepEqual(paths(slices), [files.map((entry) => entry.path)]);
  assert.deepEqual([slices.files, slices.chars, slices.hunks, slices.charsBudget, slices.filesBudget], [5, 15_000, 10, SLICE_TARGET_CHARS, SLICE_MAX_FILES]);
  assert.equal(slices.slices[0].index, 1, "slice positions are 1-based");
  assert.deepEqual([slices.slices[0].chars, slices.slices[0].hunks, slices.slices[0].oversized], [15_000, 10, false]);
  // The plan carries each file's own record, unaltered.
  assert.deepEqual(slices.slices[0].files[0], { path: files[0].path, status: "modified", chars: 3000, hunks: 2 });
  // Nothing to plan is an empty plan, not an error.
  assert.deepEqual(plan([]), { slices: [], files: 0, chars: 0, hunks: 0, charsBudget: SLICE_TARGET_CHARS, filesBudget: SLICE_MAX_FILES });
});

test("planSlices: groups are packed sequentially — a group joins the open slice while both bounds hold, then opens the next", () => {
  // 30,000 characters per file: two never fit a 32,000-character slice, so every file is its own slice.
  assert.deepEqual(paths(plan(row(4, 30_000))), [["src/file-000.ts"], ["src/file-001.ts"], ["src/file-002.ts"], ["src/file-003.ts"]]);
  // 10,000 characters per file: three fit, the fourth does not.
  assert.deepEqual(paths(plan(row(5, 10_000))), [
    ["src/file-000.ts", "src/file-001.ts", "src/file-002.ts"],
    ["src/file-003.ts", "src/file-004.ts"],
  ]);
  // Tiny files are bound by the file count instead.
  const many = row(30, 100);
  const slices = plan(many);
  assert.deepEqual(slices.slices.map((slice) => slice.files.length), [16, 14]);
  assert.deepEqual(flattened(slices), many.map((entry) => entry.path), "every file exactly once, nothing reordered");
});

test("planSlices: path order gives directory locality — one directory's files are contiguous, and directories are not interleaved", () => {
  // Change-set order is path order: src/cli/* sorts before src/core/*.
  const files = [...row(20, 1000, "src/cli"), ...row(20, 1000, "src/core")];
  const slices = plan(files);
  assert.deepEqual(paths(slices), [
    files.slice(0, 16).map((entry) => entry.path),
    files.slice(16, 32).map((entry) => entry.path),
    files.slice(32).map((entry) => entry.path),
  ]);
  for (const slice of slices.slices) {
    const directories = new Set(slice.files.map((entry) => entry.path.split("/").slice(0, -1).join("/")));
    assert.ok(directories.size <= 2, `a slice of sixteen consecutive paths spans at most two directories (${[...directories].join(", ")})`);
  }
  // The second slice is the one that straddles the directory boundary; the others sit in one directory each.
  assert.deepEqual(slices.slices.map((slice) => new Set(slice.files.map((entry) => entry.path.split("/").slice(0, -1).join("/"))).size), [1, 2, 1]);
});

// ---------------------------------------------------------------------------
// Files that belong together
// ---------------------------------------------------------------------------

test("planSlices: a test file shares its source's slice, whichever test marker or directory names it", () => {
  // Each pair fills a slice, so a pair is one slice and the packing cannot hide the pairing.
  const files = [
    file("src/pay.ts", PAIR), file("src/util.ts", PAIR), file("src/baz.tsx", PAIR),
    file("src/__tests__/ledger.test.ts", PAIR), file("src/ledger.ts", PAIR),
    file("src/test-foo.ts", PAIR), file("src/foo.ts", PAIR),
    file("tests/pay.test.ts", PAIR), file("tests/unit/util.spec.ts", PAIR),
    file("src/bar_test.ts", PAIR), file("src/bar.ts", PAIR), file("src/baz.test.tsx", PAIR), file("src/test_qux.ts", PAIR), file("src/qux.ts", PAIR),
  ];
  assert.deepEqual(paths(plan(files)), [
    ["src/pay.ts", "tests/pay.test.ts"],
    ["src/util.ts", "tests/unit/util.spec.ts"],
    ["src/baz.tsx", "src/baz.test.tsx"],
    ["src/__tests__/ledger.test.ts", "src/ledger.ts"],
    ["src/test-foo.ts", "src/foo.ts"],
    ["src/bar_test.ts", "src/bar.ts"],
    ["src/test_qux.ts", "src/qux.ts"],
  ]);
  // Several tests of one name all join their source while the group fits.
  assert.deepEqual(paths(plan([file("src/pay.ts", 10_000), file("tests/unit/pay.test.ts", 10_000), file("tests/integration/pay.test.ts", 10_000), file("src/other.ts", 10_000)])), [
    ["src/pay.ts", "tests/unit/pay.test.ts", "tests/integration/pay.test.ts"],
    ["src/other.ts"],
  ]);
});

test("planSlices: a test joins the source with its stem in its own directory when there is one, otherwise the first such source in change-set order", () => {
  // `src/b/__tests__/util.test.ts` pairs with `src/b/util.ts` — the same directory once `__tests__` is ignored — not with the earlier `src/a/util.ts`.
  // `tests/unit/util.test.ts` is in no source's directory, so it takes the first source with its stem: `src/a/util.ts`.
  const files = [file("src/a/util.ts", PAIR), file("src/b/util.ts", 8_000), file("src/b/__tests__/util.test.ts", 8_000), file("tests/unit/util.test.ts", PAIR)];
  assert.deepEqual(paths(plan(files)), [
    ["src/a/util.ts", "tests/unit/util.test.ts"],
    ["src/b/util.ts", "src/b/__tests__/util.test.ts"],
  ]);
});

test("planSlices: pairing is by stem only — case, near-misses, tests without a reviewed source and test-to-test pairs do not merge", () => {
  // `Pay.ts` is not `pay.ts`. The test sorts before its source, so the slice lists the test first: files stay in change-set order.
  assert.deepEqual(paths(plan([file("src/Pay.ts", PAIR), file("tests/pay.test.ts", PAIR), file("src/pay.ts", PAIR)])), [
    ["src/Pay.ts"],
    ["tests/pay.test.ts", "src/pay.ts"],
  ]);
  // `.spec-` is not `.spec`, and `paytester` is not `pay`: were either paired with `src/pay.ts`, the file between them would be pushed out of its slice.
  assert.deepEqual(paths(plan([file("src/pay.ts", 13_000), file("src/pay.mid.ts", 16_000), file("src/pay.spec-helper.ts", 13_000), file("src/paytester.ts", 13_000)])), [
    ["src/pay.ts", "src/pay.mid.ts"],
    ["src/pay.spec-helper.ts", "src/paytester.ts"],
  ]);
  // Two tests of one name with no reviewed source are two tests, not a test and its source.
  assert.deepEqual(paths(plan([file("tests/unit/pay.test.ts", PAIR), file("tests/integration/pay.test.ts", PAIR), file("src/other.ts", PAIR)])), [
    ["tests/unit/pay.test.ts", "tests/integration/pay.test.ts"],
    ["src/other.ts"],
  ]);
  // A test whose source is not part of the change is reviewed on its own.
  assert.deepEqual(paths(plan([file("src/a.ts", 10_000), file("tests/orphan.test.ts", 10_000)])), [["src/a.ts", "tests/orphan.test.ts"]]);
});

test("planSlices: a structural coupling shares a slice — a definition and the changed call sites of its symbol", () => {
  // `src/a.ts` defines `run`; its call site changed in `src/c.ts`. The file between them in path order is not pulled in.
  const files = [file("src/a.ts", PAIR), file("src/b.ts", PAIR), file("src/c.ts", PAIR)];
  const slices = plan(files, map(entry("src/a.ts", [site("run", "src/c.ts")])));
  assert.deepEqual(paths(slices), [["src/a.ts", "src/c.ts"], ["src/b.ts"]]);
  assert.deepEqual([slices.slices[0].chars, slices.slices[0].hunks], [SLICE_TARGET_CHARS, 2]);
  // The same coupling stated from the caller's side, or on a symbol with no symbols list, groups the same way.
  assert.deepEqual(paths(plan(files, map(entry("src/c.ts", [], []), entry("src/a.ts", [site("run", "src/c.ts")])))), paths(slices));
  // Transitive: a ↔ b, then b's symbol ↔ c, while the three fit one slice.
  const light = files.map((entry) => ({ ...entry, chars: 6_000 }));
  assert.deepEqual(paths(plan(light, map(entry("src/a.ts", [site("run", "src/b.ts")]), entry("src/b.ts", [site("call", "src/c.ts")])))), [
    ["src/a.ts", "src/b.ts", "src/c.ts"],
  ]);
});

test("planSlices: only a changed call site in another reviewed file couples two files", () => {
  // Three files of half a slice each (dogfood F-251): plain packing takes the first two together and leaves the third alone, so a coupling of the first with the third — behind the second — is the one thing that would change the plan.
  const three = [file("src/a.ts", PAIR), file("src/mid.ts", PAIR), file("src/b.ts", PAIR)];
  const packed = [["src/a.ts", "src/mid.ts"], ["src/b.ts"]];
  const coupled = [["src/a.ts", "src/b.ts"], ["src/mid.ts"]];
  // A changed site couples: the pair is one group, placed where its first file comes, and the file between them is pushed out.
  assert.deepEqual(paths(plan(three, map(entry("src/a.ts", [site("run", "src/b.ts")])))), coupled);
  // An unchanged caller is context, not a file to review together: the same map with the site unchanged leaves the plan as packing alone makes it. A site inside the same file couples nothing either.
  assert.deepEqual(paths(plan(three, map(entry("src/a.ts", [site("run", "src/b.ts", false), site("self", "src/a.ts")])))), packed);
  // A site in a file the change filter withheld, a deleted file, or any other file outside the reviewed set couples nothing — not even through it: `run` of src/a.ts is called from the unreviewed src/x.ts, and x's own site would have reached src/b.ts.
  const outside = map(
    entry("src/a.ts", [site("run", "docs/readme.md"), site("run", "src/gone.ts"), site("run", "src/x.ts")]),
    entry("src/x.ts", [site("call", "src/b.ts")]),
    entry("src/unreviewed.ts", [site("call", "src/b.ts")]),
  );
  assert.deepEqual(paths(plan(three, outside)), packed);
});

test("planSlices: under contention a changed symbol stays with its changed call sites and its test goes to another slice", () => {
  // a ↔ b is structural (26,000 together); a's test would make 36,000, past the target, so the test is reviewed on its own.
  const files = [file("src/a.ts", 16_000), file("src/b.ts", 10_000), file("tests/a.test.ts", 10_000)];
  assert.deepEqual(paths(plan(files, map(entry("src/a.ts", [site("run", "src/b.ts")])))), [
    ["src/a.ts", "src/b.ts"],
    ["tests/a.test.ts"],
  ]);
  // Without the structural coupling the test joins its source, and b is the one left over.
  assert.deepEqual(paths(plan(files)), [["src/a.ts", "tests/a.test.ts"], ["src/b.ts"]]);
  // Every coupling still merges when all three fit.
  assert.deepEqual(paths(plan(files.map((entry) => ({ ...entry, chars: 6_000 })), map(entry("src/a.ts", [site("run", "src/b.ts")])))), [
    ["src/a.ts", "src/b.ts", "tests/a.test.ts"],
  ]);
});

test("planSlices: groups merge only while they fit one slice, so no group is ever too large for a slice by merging", () => {
  // Twenty coupled files of 1,000 characters: the sixteenth file fills the file cap, and the rest stay outside the group.
  const files = row(20, 1_000);
  const star = map(entry(files[0].path, files.slice(1).map((entry) => site("run", entry.path))));
  const slices = plan(files, star);
  assert.deepEqual(slices.slices.map((slice) => slice.files.length), [16, 4]);
  // Seventeen files of 1,800 characters would pass the character bound and fail the file count; sixteen files of 2,100 characters pass the file count and fail the characters.
  const seventeen = plan(row(17, 1_800), map(entry("src/file-000.ts", row(17, 1_800).slice(1).map((entry) => site("run", entry.path)))));
  assert.deepEqual(seventeen.slices.map((slice) => slice.files.length), [16, 1]);
  const heavy = row(16, 2_100);
  assert.deepEqual(plan(heavy, map(entry(heavy[0].path, heavy.slice(1).map((entry) => site("run", entry.path))))).slices.map((slice) => slice.files.length), [15, 1]);
});

// ---------------------------------------------------------------------------
// Oversized slices and the 16-slice rule
// ---------------------------------------------------------------------------

test("planSlices: a file too large for a slice is one oversized slice by itself, and the next file opens the next slice", () => {
  const slices = plan([file("src/big.ts", SLICE_TARGET_CHARS * 2, 9), file("src/small.ts", 1_000)]);
  assert.deepEqual(paths(slices), [["src/big.ts"], ["src/small.ts"]]);
  assert.deepEqual([slices.slices[0].chars, slices.slices[0].hunks, slices.slices[0].oversized], [SLICE_TARGET_CHARS * 2, 9, true]);
  assert.equal(slices.slices[1].oversized, false);
  // Exactly at the target is not oversized.
  assert.equal(plan([file("src/edge.ts", SLICE_TARGET_CHARS)]).slices[0].oversized, false);
  assert.equal(plan([file("src/edge.ts", SLICE_TARGET_CHARS + 1)]).slices[0].oversized, true);
  // A single file can exceed the inline cap: the plan reports its real size and the flag, so the delivery can stop at the cap and leave the rest to coverage passes.
  const huge = plan([file("src/huge.ts", SLICE_INLINE_MAX_CHARS + 5_000)]);
  assert.deepEqual([huge.slices[0].chars, huge.slices[0].oversized, huge.chars], [SLICE_INLINE_MAX_CHARS + 5_000, true, SLICE_INLINE_MAX_CHARS + 5_000]);
});

test("planSlices: a file count past the file cap is oversized too", () => {
  // 320 one-hunk files need the file cap to grow past SLICE_MAX_FILES (see the 16-slice rule below); a slice holding more files than the standard cap is flagged.
  const slices = plan(row(320, 100));
  assert.ok(slices.filesBudget > SLICE_MAX_FILES);
  for (const slice of slices.slices) assert.equal(slice.oversized, slice.files.length > SLICE_MAX_FILES, `slice ${slice.index}: ${slice.files.length} files`);
  assert.ok(slices.slices.some((slice) => slice.oversized), "at least one slice is past the standard file cap");
});

test("planSlices: more than sixteen slices' worth is repacked at ceil(total / 16) characters", () => {
  // 64 files of 10,000 characters: three per slice at the target, so 22 slices; 640,000 / 16 = 40,000 lets four fit, so exactly sixteen.
  const files = row(64, 10_000);
  const slices = plan(files);
  assert.equal(slices.charsBudget, 40_000);
  assert.equal(slices.filesBudget, SLICE_MAX_FILES, "only the character budget rose");
  assert.equal(slices.slices.length, MAX_SLICES);
  assert.deepEqual(slices.slices.map((slice) => slice.files.length), Array(16).fill(4));
  assert.deepEqual(flattened(slices), files.map((entry) => entry.path), "still every file once, in change-set order");
  assert.ok(slices.slices.every((slice) => slice.chars <= slices.charsBudget && slice.oversized), "each slice holds 40,000 characters: within the raised budget, past the standard target");
  // Exactly sixteen slices at the target are left alone, half empty as they are.
  const sixteen = plan(row(16, 20_000));
  assert.deepEqual([sixteen.slices.length, sixteen.charsBudget, sixteen.slices[0].chars], [MAX_SLICES, SLICE_TARGET_CHARS, 20_000]);
});

test("planSlices: sequential packing leaves slices partly empty, so the budget grows to the smallest one that fits sixteen slices", () => {
  // 50 files of 10,000 characters: three per slice at the target, so seventeen slices; ceil(500,000 / 16) = 31,250 still gives three per slice — seventeen again;
  // 40,000 is the first budget that lets four fit — thirteen slices — and 39,999 is not.
  const files = row(50, 10_000);
  const slices = plan(files);
  assert.equal(slices.charsBudget, 40_000);
  assert.equal(slices.slices.length, 13);
  assert.deepEqual(slices.slices.map((slice) => slice.files.length), [...Array(12).fill(4), 2]);
  assert.deepEqual(flattened(slices), files.map((entry) => entry.path));
  for (const slice of slices.slices) assert.ok(slice.chars <= 40_000);
  // Two below the rule's own budget is not a boundary: a change needing just one more slice than allowed is repacked the same way.
  const seventeen = row(17, 24_000);
  const repacked = plan(seventeen);
  // ceil(408,000 / 16) = 25,500 still gives one file per slice — seventeen; 48,000 is the first budget that lets two 24,000 files share one, for nine.
  assert.deepEqual([repacked.charsBudget, repacked.slices.length], [48_000, 9]);
});

test("planSlices: the file cap grows only when no character budget can fit the files into sixteen slices", () => {
  // 320 tiny files: sixteen per slice is twenty slices, and no character budget changes that — the count binds. Twenty per slice is sixteen.
  const files = row(320, 100);
  const slices = plan(files);
  assert.deepEqual([slices.charsBudget, slices.filesBudget, slices.slices.length], [SLICE_TARGET_CHARS, 20, MAX_SLICES]);
  assert.deepEqual(flattened(slices), files.map((entry) => entry.path));
  assert.ok(slices.slices.every((slice) => slice.files.length <= 20 && slice.chars <= SLICE_TARGET_CHARS));
});

test("planSlices: a large change never plans more than sixteen slices, however its sizes are mixed", () => {
  // Sizes chosen so the file count and the character budget each bind in places, with oversized files between them.
  const files = Array.from({ length: 300 }, (_, index) => file(`src/f${String(index).padStart(3, "0")}.ts`, [0, 100, 9_000, 40_000, 700][index % 5], (index % 4) + 1));
  const slices = plan(files);
  assert.ok(slices.slices.length <= MAX_SLICES, `${slices.slices.length} slices`);
  assert.deepEqual(flattened(slices), files.map((entry) => entry.path));
  assert.equal(slices.chars, files.reduce((sum, entry) => sum + entry.chars, 0));
  assert.equal(slices.hunks, files.reduce((sum, entry) => sum + entry.hunks, 0));
  // Every slice respects the budgets the plan was packed under.
  for (const slice of slices.slices) {
    assert.ok(slice.chars <= slices.charsBudget && slice.files.length <= slices.filesBudget, `${slice.index}: ${slice.chars} characters, ${slice.files.length} files`);
  }
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

/** A structure whose contention makes merge order matter: the centre couples to four leaves, and only two of them fit beside it. */
function star() {
  const centre = "src/centre.ts";
  const leaves = ["src/l-a.ts", "src/l-b.ts", "src/l-c.ts", "src/l-d.ts"];
  const files = [file(centre, 10_000), ...leaves.map((path) => file(path, 10_000))];
  const entries = [
    entry(centre, [site("run", leaves[0]), site("run", leaves[1]), site("run", leaves[2]), site("run", leaves[3])]),
    entry(leaves[3], [site("wrap", centre)]),
  ];
  return { files, entries };
}

const shuffle = (items, seed) => {
  const out = [...items];
  let state = seed;
  const next = () => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let index = out.length - 1; index > 0; index--) {
    const pick = Math.floor(next() * (index + 1));
    [out[index], out[pick]] = [out[pick], out[index]];
  }
  return out;
};

test("planSlices: the same input gives the same plan", () => {
  const { files, entries } = star();
  const first = plan(files, map(...entries));
  assert.deepEqual(plan(files, map(...entries)), first);
  // Contention is present, so the plan is a choice and not a foregone conclusion: two leaves share the centre's slice and two do not.
  assert.deepEqual(paths(first), [
    ["src/centre.ts", "src/l-a.ts", "src/l-b.ts"],
    ["src/l-c.ts", "src/l-d.ts"],
  ]);
  // The lowest positions win the contention: that is the choice, and it is the same every time.
  assert.ok(first.slices[0].files.map((entry) => entry.path).includes("src/l-a.ts"));
});

test("planSlices: the plan does not depend on the order the structural map lists its files and call sites in", () => {
  const { files, entries } = star();
  const expected = JSON.stringify(plan(files, map(...entries)));
  // The map's files in several orders, each file's sites in several orders; at least one of them really is a different order.
  const orders = Array.from({ length: 12 }, (_, index) => index + 1).map((seed) => shuffle(entries, seed).map((item) => ({ ...item, sites: shuffle(item.sites, seed + 17) })));
  assert.ok(orders.some((reordered) => JSON.stringify(reordered.map((item) => item.path)) !== JSON.stringify(entries.map((item) => item.path))), "some order moves the map's files");
  assert.ok(orders.some((reordered) => JSON.stringify(reordered[0].sites.map((item) => item.path)) !== JSON.stringify(entries[0].sites.map((item) => item.path))), "some order moves a file's sites");
  for (const [index, reordered] of orders.entries()) {
    assert.equal(JSON.stringify(plan(files, map(reordered[0], ...reordered.slice(1)))), expected, `order ${index + 1}`);
  }
  // A map that repeats a coupling, or lists an unreviewed file first, changes nothing either.
  const duplicated = map(entry("src/unreviewed.ts", [site("x", "src/centre.ts")]), ...entries, entries[0]);
  assert.equal(JSON.stringify(plan(files, duplicated)), expected);
  // No map at all is its own plan: the same files, packed purely by path order.
  const bare = plan(files);
  assert.deepEqual(paths(bare), [["src/centre.ts", "src/l-a.ts", "src/l-b.ts"], ["src/l-c.ts", "src/l-d.ts"]]);
  assert.equal(JSON.stringify(plan(files, { structure: null })), JSON.stringify(bare));
  assert.equal(JSON.stringify(plan(files, { structure: undefined })), JSON.stringify(bare));
});

test("planSlices: the input's own objects are never mutated, so planning twice cannot feed back", () => {
  const { files, entries } = star();
  const snapshot = JSON.stringify({ files, entries });
  plan(files, map(...entries));
  plan(files, map(...entries));
  assert.equal(JSON.stringify({ files, entries }), snapshot);
});

test("the public index exports the planner and its bounds (ADR 0027)", async () => {
  const index = await import("../../dist/index.js");
  const functions = ["isLargeChange", "planSlices", "sliceFilesOf"];
  const bounds = ["MAX_SLICES", "SLICE_FANOUT_CONCURRENCY", "SLICE_FANOUT_MIN_CHARS", "SLICE_FANOUT_MIN_FILES", "SLICE_FANOUT_MIN_FILES_CHARS", "SLICE_INLINE_MAX_CHARS", "SLICE_MAX_FILES", "SLICE_TARGET_CHARS"];
  for (const name of functions) assert.equal(typeof index[name], "function", name);
  for (const name of bounds) assert.equal(typeof index[name], "number", name);
  assert.equal(index.SLICE_FANOUT_MIN_CHARS, SLICE_FANOUT_MIN_CHARS, "the same constants, not copies");
  assert.equal(index.planSlices, planSlices);
});
