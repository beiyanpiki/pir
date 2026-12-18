import { test } from "node:test";
import assert from "node:assert/strict";
import { ChangeCoverage, COVERAGE_PASS_MAX_CHARS, COVERAGE_PASS_MAX_HUNKS, hunksUncoveredByReads } from "../../dist/core/change-coverage.js";
import { parseUnifiedDiff } from "../../dist/changes/diff.js";

const PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@ first
 keep1
+added
 keep3
 keep4
@@ -10,2 +12,2 @@ second
-removed
+replaced
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
index 3333333..0000000
--- a/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-gone1
-gone2
diff --git a/old.ts b/renamed.ts
similarity index 100%
rename from old.ts
rename to renamed.ts
diff --git a/old2.ts b/new2.ts
similarity index 90%
rename from old2.ts
rename to new2.ts
@@ -1,2 +1,3 @@ rename-edit
 ctx
+new line
 ctx2
`;

function coverage(patch = PATCH) {
  return new ChangeCoverage({ files: parseUnifiedDiff(patch).files });
}

test("counts: hunks across files; hunk-less entries (pure rename, binary) excluded", () => {
  // src/a.ts: 2 hunks; gone.ts: 1 deleted-side hunk; new2.ts: 1 hunk.
  // renamed.ts (similarity 100%, no hunks) has nothing observable.
  assert.deepEqual(coverage().counts(), { hunksTotal: 4, hunksCovered: 0, filesTotal: 3, filesCovered: 0 });
});

test("read windows: exact hit and EOF-null open range", () => {
  const c = coverage();
  c.recordRead("src/a.ts", { startLine: 1, endLine: 4 });
  c.recordRead("src/a.ts", { startLine: 12, endLine: null });
  assert.deepEqual(c.counts(), { hunksTotal: 4, hunksCovered: 2, filesTotal: 3, filesCovered: 1 });
});

test("boundary: a read ending on the hunk's last line covers it; gaps stay uncovered", () => {
  const c = coverage();
  c.recordRead("src/a.ts", { startLine: 4, endLine: 11 });
  const counts = c.counts();
  assert.equal(counts.hunksCovered, 1);
  // single-line hunk boundary: read of exactly the hunk's line covers it
  const single = coverage(`diff --git a/s.ts b/s.ts
index 1111111..2222222 100644
--- a/s.ts
+++ b/s.ts
@@ -7,1 +7,2 @@ one-liner
 keep
+added`);
  single.recordRead("s.ts", { startLine: 8, endLine: 8 });
  assert.equal(single.counts().hunksCovered, 1);
  single.recordRead("s.ts", { startLine: 9, endLine: 20 });
  assert.equal(single.counts().hunksCovered, 1);
});

test("degenerate windows (end before start) cover nothing", () => {
  const c = coverage();
  c.recordRead("src/a.ts", { startLine: 5, endLine: 4 });
  assert.equal(c.counts().hunksCovered, 0);
});

test("recordHunk covers paged hunks including deleted-side ones; unknown entries ignored", () => {
  const c = coverage();
  c.recordHunk("gone.ts", 0);
  c.recordHunk("src/a.ts", 0);
  c.recordHunk("src/a.ts", 9);
  c.recordHunk("nope.ts", 0);
  assert.equal(c.counts().hunksCovered, 2);
  // deleted files have no head-side interval: a head read cannot cover their hunks
  c.recordRead("gone.ts", { startLine: 1, endLine: 5 });
  assert.equal(c.counts().hunksCovered, 2);
});

test("renames are accounted under the new path only", () => {
  const c = coverage();
  c.recordRead("old2.ts", { startLine: 1, endLine: 5 });
  assert.equal(c.counts().hunksCovered, 0);
  c.recordRead("new2.ts", { startLine: 2, endLine: 2 });
  assert.equal(c.counts().hunksCovered, 1);
  c.recordHunk("renamed.ts", 0);
  assert.equal(c.counts().hunksCovered, 1);
});

test("files detail is capped at 200 while counts cover every file", () => {
  let patch = "";
  for (let i = 0; i < 250; i++) {
    patch += `diff --git a/f${i}.ts b/f${i}.ts
index 1111111..2222222 100644
--- a/f${i}.ts
+++ b/f${i}.ts
@@ -1,1 +1,2 @@ f${i}
 ctx
+added
`;
  }
  const summary = coverage(patch).summary();
  assert.equal(summary.filesTotal, 250);
  assert.equal(summary.hunksTotal, 250);
  assert.equal(summary.files.length, 200);
});

test("unreadHunks enumerates uncovered hunks in file order up to the limit (coverage follow-up)", () => {
  const c = coverage();
  c.recordHunk("gone.ts", 0);
  c.recordRead("src/a.ts", { startLine: 1, endLine: 4 });
  assert.deepEqual(c.unreadHunks(10), [
    { path: "src/a.ts", hunkIndex: 1 },
    { path: "new2.ts", hunkIndex: 0 },
  ]);
  assert.deepEqual(c.unreadHunks(1), [{ path: "src/a.ts", hunkIndex: 1 }]);
  assert.deepEqual(c.unreadHunks(0), []);
});

// ---------------------------------------------------------------------------
// Coverage passes (ADR 0025): the planner walks the unread hunks and packs
// them into bounded deliveries; the completion check is a pure function over
// the same intersection rule the ledger counts by.
// ---------------------------------------------------------------------------

const BOUNDS = { maxChars: COVERAGE_PASS_MAX_CHARS, maxHunks: COVERAGE_PASS_MAX_HUNKS };

/** One file's unified diff from its hunk bodies; every hunk carries a distinct section heading. */
function fileDiff(path, bodies, { status = "modified" } = {}) {
  const header = status === "added" ? "new file mode 100644\n--- /dev/null\n" : status === "deleted" ? "deleted file mode 100644\n" : "";
  let old = 1;
  let next = 1;
  let text = `diff --git a/${path} b/${path}\n${header}--- ${status === "added" ? "/dev/null" : `a/${path}`}\n+++ ${status === "deleted" ? "/dev/null" : `b/${path}`}\n`;
  bodies.forEach((lines, index) => {
    const removed = lines.filter((line) => line.startsWith("-")).length;
    const added = lines.filter((line) => line.startsWith("+")).length;
    const kept = lines.length - removed - added;
    text += `@@ -${old},${removed + kept} +${status === "deleted" ? 0 : next},${status === "deleted" ? 0 : added + kept} @@ part ${index}\n${lines.join("\n")}\n`;
    old += removed + kept;
    next += added + kept;
  });
  return text;
}

/** Characters one hunk costs a pass: its header and each raw line, one newline each. */
const passChars = (hunk) => hunk.header.length + hunk.lines.reduce((sum, line) => sum + line.length + 1, 0);

test("nextCoveragePass: the bounds are the shared 24,000-character tool-output cap and 40 hunks", () => {
  assert.equal(COVERAGE_PASS_MAX_CHARS, 24_000);
  assert.equal(COVERAGE_PASS_MAX_HUNKS, 40);
});

test("nextCoveragePass: null when every hunk is covered, and for a change with nothing to account", () => {
  const c = coverage();
  c.recordHunk("src/a.ts", 0);
  c.recordRead("src/a.ts", { startLine: 12, endLine: 13 });
  c.recordHunk("gone.ts", 0);
  c.recordRead("new2.ts", { startLine: 1, endLine: 3 });
  assert.deepEqual(c.counts(), { hunksTotal: 4, hunksCovered: 4, filesTotal: 3, filesCovered: 3 });
  assert.equal(c.nextCoveragePass(BOUNDS), null);
  assert.equal(coverage("diff --git a/old.ts b/renamed.ts\nsimilarity index 100%\nrename from old.ts\nrename to renamed.ts\n").nextCoveragePass(BOUNDS), null);
});

test("nextCoveragePass walks the unread hunks in file order then hunk index, skipping the covered ones", () => {
  const c = coverage();
  c.recordRead("src/a.ts", { startLine: 1, endLine: 4 });
  const pass = c.nextCoveragePass(BOUNDS);
  assert.deepEqual(pass, {
    hunks: [
      { path: "src/a.ts", hunkIndex: 1, header: "@@ -10,2 +12,2 @@ second", lines: ["-removed", "+replaced"], remainingLines: 0, offset: 0, newStart: 12, newLineCount: 2, deliveredAfter: 0 },
      { path: "gone.ts", hunkIndex: 0, header: "@@ -1,2 +0,0 @@", lines: ["-gone1", "-gone2"], remainingLines: 0, offset: 0, newStart: 0, newLineCount: 0, deliveredAfter: 0 },
      { path: "new2.ts", hunkIndex: 0, header: "@@ -1,2 +1,3 @@ rename-edit", lines: [" ctx", "+new line", " ctx2"], remainingLines: 0, offset: 0, newStart: 1, newLineCount: 3, deliveredAfter: 0 },
    ],
    hunksTotal: 4, filesTotal: 3, unreadBefore: 3, unreadAfter: 0,
  });
  // Planning is read-only: nothing is covered until the session that received the hunks is replayed.
  assert.equal(c.counts().hunksCovered, 1);
  for (const hunk of pass.hunks) c.recordHunk(hunk.path, hunk.hunkIndex);
  assert.equal(c.counts().hunksCovered, 4);
  assert.equal(c.nextCoveragePass(BOUNDS), null);
});

test("nextCoveragePass packs by the character cap and stops at the first hunk that does not fit", () => {
  // The four hunks cost 49, 43, 29 and 48 characters (header plus raw lines).
  assert.deepEqual(coverage().nextCoveragePass(BOUNDS).hunks.map((hunk) => passChars(hunk)), [49, 43, 29, 48]);
  const c = coverage();
  c.recordRead("src/a.ts", { startLine: 1, endLine: 4 });
  // 43 + 29 = 72 is exactly the next two: the third would cross the bound, so it opens the next pass.
  const first = c.nextCoveragePass({ maxChars: 72, maxHunks: 40 });
  assert.deepEqual(first.hunks.map((hunk) => [hunk.path, hunk.hunkIndex]), [["src/a.ts", 1], ["gone.ts", 0]]);
  assert.equal(first.unreadBefore, 3);
  assert.equal(first.unreadAfter, 1);
  // One character less drops gone.ts#0 — a hunk is never split to make it fit.
  assert.deepEqual(coverage().nextCoveragePass({ maxChars: 71, maxHunks: 40 }).hunks.map((hunk) => hunk.path), ["src/a.ts"]);
  // The hunks the first pass delivered count once replayed, and the next pass starts where it stopped.
  for (const hunk of first.hunks) c.recordHunk(hunk.path, hunk.hunkIndex);
  const second = c.nextCoveragePass({ maxChars: 72, maxHunks: 40 });
  assert.deepEqual(second.hunks.map((hunk) => [hunk.path, hunk.hunkIndex]), [["new2.ts", 0]]);
  assert.equal(second.unreadBefore, 1);
  assert.equal(second.unreadAfter, 0);
  for (const hunk of second.hunks) c.recordHunk(hunk.path, hunk.hunkIndex);
  assert.equal(c.nextCoveragePass({ maxChars: 72, maxHunks: 40 }), null);
});

test("nextCoveragePass packs by the hunk cap", () => {
  const pass = coverage().nextCoveragePass({ maxChars: 24_000, maxHunks: 3 });
  assert.deepEqual(pass.hunks.map((hunk) => [hunk.path, hunk.hunkIndex]), [["src/a.ts", 0], ["src/a.ts", 1], ["gone.ts", 0]]);
  assert.equal(pass.unreadBefore, 4);
  assert.equal(pass.unreadAfter, 1);
  assert.deepEqual(coverage().nextCoveragePass({ maxChars: 24_000, maxHunks: 1 }).hunks.map((hunk) => [hunk.path, hunk.hunkIndex]), [["src/a.ts", 0]]);
});

/** A 25-line hunk whose lines cost 11 characters each, with a bound that admits exactly ten lines a pass. */
function oversized(added = true) {
  const body = Array.from({ length: 25 }, (_, i) => `${added ? "+" : "-"}line ${String(i).padStart(4, "0")}`);
  const patch = fileDiff(added ? "src/gen.ts" : "src/gone.ts", [body], { status: added ? "added" : "deleted" });
  const { header } = parseUnifiedDiff(patch).files[0].hunks[0];
  return { body, ledger: coverage(patch), bound: { maxChars: header.length + 10 * 11, maxHunks: 40 } };
}

const delivered = (hunk) => [hunk.hunkIndex, hunk.offset, hunk.lines.length, hunk.remainingLines];

test("nextCoveragePass delivers an oversized first hunk as a leading slice and ends the chunk there", () => {
  // One hunk of 20 ten-character lines: whole, it is its header plus 20 x 11 characters.
  const body = Array.from({ length: 20 }, (_, i) => `+line ${String(i).padStart(4, "0")}`);
  assert.equal(body[0].length, 10);
  const patch = fileDiff("src/big.ts", [body, ["+small"]], { status: "added" });
  const c = coverage(patch);
  const { header } = parseUnifiedDiff(patch).files[0].hunks[0];
  const maxChars = header.length + 5 * 11; // exactly five whole lines fit
  const pass = c.nextCoveragePass({ maxChars, maxHunks: 40 });
  assert.equal(pass.hunks.length, 1, "the following small hunk is not read ahead into this pass");
  const slice = pass.hunks[0];
  assert.equal(slice.path, "src/big.ts");
  assert.equal(slice.hunkIndex, 0);
  assert.equal(slice.offset, 0);
  assert.equal(slice.lines.length, 5);
  assert.deepEqual(slice.lines, body.slice(0, 5));
  assert.equal(slice.remainingLines, 15);
  // The region is the delivered lines': the first five added lines of the hunk, not the hunk's twenty.
  assert.deepEqual([slice.newStart, slice.newLineCount], [1, 5]);
  assert.equal(passChars(slice), maxChars);
  assert.equal(pass.unreadBefore, 2);
  assert.equal(pass.unreadAfter, 2, "a hunk only partly delivered is still unread");
  // The slice covers nothing yet: the ledger places the delivered lines and waits for the rest.
  c.recordHunk(slice.path, slice.hunkIndex, slice.lines.length, slice.offset);
  assert.deepEqual(c.counts(), { hunksTotal: 2, hunksCovered: 0, filesTotal: 1, filesCovered: 0 });
  // Under the same bound the next pass takes the next five lines.
  assert.deepEqual(c.nextCoveragePass({ maxChars, maxHunks: 40 }).hunks.map(delivered), [[0, 5, 5, 10]]);
  // Under a bound that fits, the next pass resumes at the first undelivered line and delivers the remainder whole.
  const next = c.nextCoveragePass(BOUNDS);
  assert.deepEqual(next.hunks.map(delivered), [[0, 5, 15, 0], [1, 0, 1, 0]]);
  assert.deepEqual(next.hunks[0].lines, body.slice(5));
  assert.deepEqual([next.hunks[0].newStart, next.hunks[0].newLineCount], [6, 15], "the continuation's region starts past the lines the first pass delivered");
  assert.equal(next.unreadBefore, 2);
  assert.equal(next.unreadAfter, 0);
  for (const hunk of next.hunks) c.recordHunk(hunk.path, hunk.hunkIndex, hunk.lines.length, hunk.offset);
  assert.deepEqual(c.counts(), { hunksTotal: 2, hunksCovered: 2, filesTotal: 1, filesCovered: 1 });
  assert.equal(c.nextCoveragePass(BOUNDS), null);
});

test("nextCoveragePass continues an oversized hunk at line granularity: a 2.5x hunk completes in three passes", () => {
  const { body, ledger: c, bound } = oversized();
  // 25 lines at ten a pass: two full slices and a remainder of five.
  assert.ok(bound.maxChars * 2.5 > body.reduce((sum, line) => sum + line.length + 1, 0));
  const first = c.nextCoveragePass(bound);
  assert.deepEqual(first.hunks.map(delivered), [[0, 0, 10, 15]]);
  assert.deepEqual(first.hunks[0].lines, body.slice(0, 10));
  assert.equal(first.unreadBefore, 1);
  assert.equal(first.unreadAfter, 1);
  c.recordHunk(first.hunks[0].path, 0, first.hunks[0].lines.length, first.hunks[0].offset);
  assert.deepEqual(c.counts(), { hunksTotal: 1, hunksCovered: 0, filesTotal: 1, filesCovered: 0 });
  assert.deepEqual(c.unreadHunks(10), [{ path: "src/gen.ts", hunkIndex: 0 }]);
  // The second pass resumes at the first undelivered line, with nothing repeated.
  const second = c.nextCoveragePass(bound);
  assert.deepEqual(second.hunks.map(delivered), [[0, 10, 10, 5]]);
  assert.deepEqual(second.hunks[0].lines, body.slice(10, 20));
  c.recordHunk(second.hunks[0].path, 0, second.hunks[0].lines.length, second.hunks[0].offset);
  assert.equal(c.counts().hunksCovered, 0, "two thirds delivered is not covered");
  // The last pass delivers the remainder whole; only now is the hunk covered.
  const third = c.nextCoveragePass(bound);
  assert.deepEqual(third.hunks.map(delivered), [[0, 20, 5, 0]]);
  assert.deepEqual(third.hunks[0].lines, body.slice(20));
  assert.equal(third.unreadBefore, 1);
  assert.equal(third.unreadAfter, 0);
  c.recordHunk(third.hunks[0].path, 0, third.hunks[0].lines.length, third.hunks[0].offset);
  assert.deepEqual(c.counts(), { hunksTotal: 1, hunksCovered: 1, filesTotal: 1, filesCovered: 1 });
  assert.equal(c.nextCoveragePass(bound), null);
});

test("nextCoveragePass: a delivered part's region is the new-side interval of the added lines it carries, and a part without one has none", () => {
  // Eight ten-character raw lines of one hunk of a modified file. The new-side cursor starts at the hunk's start and advances on added and context lines alike, never on a removed one: the three added lines are new-side lines 2, 4 and 6.
  const body = [" keep  000", "-drop  001", "+add   002", " keep  003", "+add   004", "-drop  005", " keep  006", "+add   007"];
  assert.ok(body.every((line) => line.length === 10));
  const patch = fileDiff("src/mixed.ts", [body]);
  const { header, newStart, newLineCount } = parseUnifiedDiff(patch).files[0].hunks[0];
  assert.deepEqual([newStart, newLineCount], [1, 6]);
  const region = (hunk) => [hunk.offset, hunk.lines.length, hunk.newStart, hunk.newLineCount];
  // Two raw lines a pass, each recorded as delivered so that the next continues the hunk.
  const c = coverage(patch);
  const two = { maxChars: header.length + 2 * 11, maxHunks: 40 };
  const passes = [];
  for (let pass = c.nextCoveragePass(two); pass; pass = c.nextCoveragePass(two)) {
    passes.push(pass.hunks[0]);
    c.recordHunk(pass.hunks[0].path, 0, pass.hunks[0].lines.length, pass.hunks[0].offset);
  }
  // Removed and context lines ahead of an added line move its new-side number; a part carrying none has no region to read.
  assert.deepEqual(passes.map(region), [[0, 2, 1, 0], [2, 2, 2, 1], [4, 2, 4, 1], [6, 2, 6, 1]]);
  // The read check follows the region: a session that received the third part is asked for its own added line, not for the hunk's six — and the first part, which carries no added line, is exempt.
  const read = (startLine, endLine) => [{ path: "src/mixed.ts", range: { startLine, endLine } }];
  assert.deepEqual(hunksUncoveredByReads([passes[0]], []), []);
  assert.deepEqual(hunksUncoveredByReads([passes[2]], read(1, 3)), ["src/mixed.ts"]);
  assert.deepEqual(hunksUncoveredByReads([passes[2]], read(4, 4)), []);
  // A context line delivered between two added lines is a new-side line too, so it lies inside their region.
  const wideLedger = coverage(patch);
  const first = wideLedger.nextCoveragePass(two).hunks[0];
  wideLedger.recordHunk(first.path, 0, first.lines.length, first.offset);
  const wide = wideLedger.nextCoveragePass({ maxChars: header.length + 3 * 11, maxHunks: 40 }).hunks[0];
  assert.deepEqual([wide.offset, wide.lines.length], [2, 3]);
  assert.deepEqual([wide.newStart, wide.newLineCount], [2, 3]);
});

test("nextCoveragePass: a deletion-only oversized hunk, which no head read can cover, still completes through continuation", () => {
  const { ledger: c, bound } = oversized(false);
  c.recordRead("src/gone.ts", { startLine: 1, endLine: null });
  let passes = 0;
  for (let pass = c.nextCoveragePass(bound); pass; pass = c.nextCoveragePass(bound)) {
    passes += 1;
    assert.equal(pass.hunks[0].newLineCount, 0);
    assert.ok(passes <= 3, "the continuation must end");
    c.recordHunk(pass.hunks[0].path, pass.hunks[0].hunkIndex, pass.hunks[0].lines.length, pass.hunks[0].offset);
  }
  assert.equal(passes, 3);
  assert.deepEqual(c.counts(), { hunksTotal: 1, hunksCovered: 1, filesTotal: 1, filesCovered: 1 });
});

test("recordHunk places a part where it lies: parts of one hunk replay in any order, and a failed one leaves a gap a pass fills — with that part's lines and no other", () => {
  // A 25-line hunk in parts (ADR 0004 Part I as amended). The last part settles first, then the first: neither makes a prefix whole.
  const { body, ledger: c, bound } = oversized();
  const record = (offset, lines) => c.recordHunk("src/gen.ts", 0, lines, offset);
  record(16, 9);
  record(0, 8);
  assert.deepEqual(c.counts(), { hunksTotal: 1, hunksCovered: 0, filesTotal: 1, filesCovered: 0 });
  // The middle part's sessions failed: its lines are the hunk's one undelivered run, and a pass resumes there — up to where the delivered last part begins.
  const pass = c.nextCoveragePass(bound);
  assert.deepEqual(pass.hunks.map(delivered), [[0, 8, 8, 0]]);
  assert.deepEqual(pass.hunks[0].lines, body.slice(8, 16));
  assert.equal(pass.hunks[0].deliveredAfter, 9, "the pass is told the hunk's last lines reached sessions already");
  assert.equal(pass.hunks[0].deliveredInParts, undefined, "a hunk nobody marked is an ordinary one to the ledger");
  assert.equal(pass.unreadBefore, 1);
  assert.equal(pass.unreadAfter, 0);
  record(8, 8);
  assert.deepEqual(c.counts(), { hunksTotal: 1, hunksCovered: 1, filesTotal: 1, filesCovered: 1 }, "the gap filled, the part after it counts as delivered: no line is delivered twice");
  assert.equal(c.nextCoveragePass(bound), null);
  // A gap larger than one pass continues like any hunk, and what is left over is the gap's, not the hunk's.
  const wide = oversized().ledger;
  wide.recordHunk("src/gen.ts", 0, 5, 0);
  wide.recordHunk("src/gen.ts", 0, 5, 20);
  const first = wide.nextCoveragePass(bound);
  assert.deepEqual(first.hunks.map(delivered), [[0, 5, 10, 5]]);
  assert.equal(first.hunks[0].deliveredAfter, 5);
  wide.recordHunk("src/gen.ts", 0, 10, 5);
  assert.deepEqual(wide.nextCoveragePass(bound).hunks.map(delivered), [[0, 15, 5, 0]]);
  wide.recordHunk("src/gen.ts", 0, 5, 15);
  assert.equal(wide.counts().hunksCovered, 1);
  assert.equal(wide.nextCoveragePass(bound), null);
  // Two gaps are two runs, each delivered as it comes — and what a pass leaves counts every run still to come, so the hunk is not reported delivered while one is (dogfood F-262).
  const twice = oversized().ledger;
  for (const [offset, lines] of [[5, 5], [15, 5]]) twice.recordHunk("src/gen.ts", 0, lines, offset);
  const opening = twice.nextCoveragePass(bound);
  assert.deepEqual(opening.hunks.map(delivered), [[0, 0, 5, 10]], "the first run whole, the other two still to come");
  assert.equal(opening.unreadBefore, 1);
  assert.equal(opening.unreadAfter, 1, "a pass that leaves two runs of the hunk does not deliver it");
  twice.recordHunk("src/gen.ts", 0, 5, 0);
  assert.deepEqual(twice.nextCoveragePass(bound).hunks.map(delivered), [[0, 10, 5, 5]]);
  assert.deepEqual(twice.nextCoveragePass(bound).hunks.map(delivered), [[0, 10, 5, 5]], "planning does not record: the run is planned again until the pass that delivers it is replayed");
  twice.recordHunk("src/gen.ts", 0, 5, 10);
  assert.deepEqual(twice.nextCoveragePass(bound).hunks.map(delivered), [[0, 20, 5, 0]]);
});

test("markDeliveryOnly: every hunk of a diff delivered in parts is covered by delivery alone — a read of it stands in for none of its undelivered lines", () => {
  // The same state — the middle part delivered, its session's read of its own lines replayed — is covered for an ordinary hunk, and is not for one of a diff delivered in parts.
  const part = (mark) => {
    const c = oversized().ledger;
    if (mark) c.markDeliveryOnly("src/gen.ts", 0);
    c.recordHunk("src/gen.ts", 0, 10, 10);
    c.recordRead("src/gen.ts", { startLine: 11, endLine: 20 });
    return c;
  };
  assert.equal(part(false).counts().hunksCovered, 1, "the ledger's rule for a hunk: a read that touches it covers it");
  const c = part(true);
  assert.deepEqual(c.counts(), { hunksTotal: 1, hunksCovered: 0, filesTotal: 1, filesCovered: 0 });
  assert.deepEqual(c.unreadHunks(10), [{ path: "src/gen.ts", hunkIndex: 0 }]);
  // What no completing session received is the passes' to deliver: the leading part's lines, whole under a bound that fits them.
  const opening = c.nextCoveragePass(BOUNDS);
  const first = opening.hunks[0];
  assert.equal(first.deliveredInParts, true, "the pass is told the hunk reached sessions in parts: what precedes its delivery may have reached slice sessions");
  assert.deepEqual(delivered(first), [0, 0, 10, 5], "the leading run whole, the trailing one still to come");
  assert.equal(opening.unreadAfter, 1, "one run delivered is not the hunk delivered");
  assert.equal(first.deliveredAfter, 0, "nothing after the run was delivered: the last part's lines are a later pass's");
  c.recordHunk("src/gen.ts", 0, 10, 0);
  assert.equal(c.counts().hunksCovered, 0, "the read of the middle part covers neither of the other two");
  assert.deepEqual(c.nextCoveragePass(BOUNDS).hunks.map(delivered), [[0, 20, 5, 0]]);
  c.recordHunk("src/gen.ts", 0, 5, 20);
  assert.equal(c.counts().hunksCovered, 1, "every line delivered: covered, as a read never made it");
  assert.equal(c.nextCoveragePass(BOUNDS), null);
  // Marked after the fact, the rule holds from then on; an unknown hunk is ignored as everywhere else.
  const late = oversized().ledger;
  late.markDeliveryOnly("src/gen.ts", 9);
  late.markDeliveryOnly("nope.ts", 0);
  late.recordHunk("src/gen.ts", 0, 10, 0);
  late.recordRead("src/gen.ts", { startLine: 1, endLine: 25 });
  assert.equal(late.counts().hunksCovered, 1);
  // A hunk that fits whole in a part is under the same rule (dogfood F-259): its failed sessions reading it is no delivery of it.
  const whole = oversized().ledger;
  whole.markDeliveryOnly("src/gen.ts", 0);
  whole.recordRead("src/gen.ts", { startLine: 1, endLine: 25 });
  assert.deepEqual(whole.counts(), { hunksTotal: 1, hunksCovered: 0, filesTotal: 1, filesCovered: 0 });
  assert.deepEqual(whole.nextCoveragePass(BOUNDS).hunks.map(delivered), [[0, 0, 25, 0]], "delivered again, whole");
  whole.recordHunk("src/gen.ts", 0, 25);
  assert.equal(whole.counts().hunksCovered, 1);
});

test("recordHunk: a get_change page, or a delivered count reaching the hunk's line count, covers a partly delivered hunk whole", () => {
  const paged = oversized().ledger;
  paged.recordHunk("src/gen.ts", 0, 10);
  assert.equal(paged.counts().hunksCovered, 0);
  paged.recordHunk("src/gen.ts", 0);
  assert.equal(paged.counts().hunksCovered, 1, "a later page delivers what the pass left out");
  const whole = oversized().ledger;
  whole.recordHunk("src/gen.ts", 0, 10);
  whole.recordHunk("src/gen.ts", 0, 25);
  assert.equal(whole.counts().hunksCovered, 1, "a count at the hunk's line count is a whole delivery");
  const ignored = oversized().ledger;
  ignored.recordHunk("src/gen.ts", 0, 10);
  ignored.recordHunk("src/gen.ts", 9, 5);
  ignored.recordHunk("nope.ts", 0, 5);
  assert.equal(ignored.counts().hunksCovered, 0, "an unknown hunk or path is still ignored");
});

test("nextCoveragePass: a single raw line longer than the cap is delivered truncated, and still counts", () => {
  const long = `+${"x".repeat(99)}`;
  const c = coverage(fileDiff("src/data.json", [[long]], { status: "added" }));
  const pass = c.nextCoveragePass({ maxChars: 40, maxHunks: 40 });
  const [slice] = pass.hunks;
  assert.equal(slice.lines.length, 1, "the line is delivered, not withheld");
  assert.equal(slice.lines[0].length, 40, "cut to the cap");
  assert.ok(slice.lines[0].startsWith("+xxxxxxxxxx"), "the leading characters survive");
  assert.match(slice.lines[0], /…\[line truncated\]$/, "the cut is visible in the line itself");
  assert.equal(slice.remainingLines, 0, "no raw line was left out entirely");
  c.recordHunk(slice.path, slice.hunkIndex, slice.lines.length, slice.offset);
  assert.deepEqual(c.counts(), { hunksTotal: 1, hunksCovered: 1, filesTotal: 1, filesCovered: 1 }, "line granularity: the cut line is the hunk's one line, so the hunk is covered");
  assert.equal(c.nextCoveragePass({ maxChars: 40, maxHunks: 40 }), null);
  // The header plus the first line can exceed the cap while the line itself fits: then the whole line is delivered.
  const fits = `+${"y".repeat(29)}`;
  const whole = coverage(fileDiff("src/data.json", [[fits, "+next"]], { status: "added" })).nextCoveragePass({ maxChars: 40, maxHunks: 40 });
  assert.deepEqual(whole.hunks[0].lines, [fits]);
  assert.equal(whole.hunks[0].remainingLines, 1);
  // The line after it is delivered by the next pass, which resumes at it.
  const resumed = coverage(fileDiff("src/data.json", [[fits, "+next"]], { status: "added" }));
  const firstSlice = resumed.nextCoveragePass({ maxChars: 40, maxHunks: 40 }).hunks[0];
  resumed.recordHunk(firstSlice.path, firstSlice.hunkIndex, firstSlice.lines.length, firstSlice.offset);
  assert.equal(resumed.counts().hunksCovered, 0);
  assert.deepEqual(resumed.nextCoveragePass({ maxChars: 40, maxHunks: 40 }).hunks.map(delivered), [[0, 1, 1, 0]]);
});

test("nextCoveragePass ignores change-filter-excluded and hunk-less files", () => {
  const hunk = { oldStart: 1, oldLineCount: 1, newStart: 1, newLineCount: 1, header: "@@ -1 +1 @@", lines: ["+x"] };
  const c = new ChangeCoverage({
    files: [
      { path: ".env", status: "added", hunks: [hunk], excluded: true, excludedReason: "secret path" },
      { path: "renamed.ts", status: "renamed", oldPath: "old.ts", hunks: [] },
      { path: "src/ok.ts", status: "modified", hunks: [hunk] },
    ],
  });
  assert.deepEqual(c.nextCoveragePass(BOUNDS).hunks.map((hunk) => hunk.path), ["src/ok.ts"]);
});

// ---------------------------------------------------------------------------
// ADR 0027: the same packing delivers one slice of a large change, over the
// files that slice owns only.
// ---------------------------------------------------------------------------

test("nextCoveragePass with `paths` delivers only those files' unread hunks, by the pass's own rules (ADR 0027)", () => {
  // Hunks cost 49, 43 (src/a.ts), 29 (gone.ts) and 48 (new2.ts) characters, in change-set order.
  const slice = (paths, options = {}) => coverage().nextCoveragePass({ ...BOUNDS, ...options, paths: new Set(paths) });
  // Files that are not adjacent in the change set, selected in any order: their hunks, in change-set order, and nothing between them.
  assert.deepEqual(slice(["new2.ts", "gone.ts"]).hunks.map((hunk) => [hunk.path, hunk.hunkIndex]), [["gone.ts", 0], ["new2.ts", 0]]);
  assert.deepEqual(slice(["gone.ts", "new2.ts"]), slice(["new2.ts", "gone.ts"]), "the selection is a set, not an order");
  // The character bound is applied across the selected files only: the files left out cost nothing.
  const tight = slice(["new2.ts", "gone.ts"], { maxChars: 72 });
  assert.deepEqual(tight.hunks.map((hunk) => hunk.path), ["gone.ts"], "29 + 48 would cross 72, so new2.ts opens the next delivery");
  assert.deepEqual(slice(["new2.ts"], { maxChars: 48 }).hunks.map((hunk) => hunk.path), ["new2.ts"], "it fits once the file before it is not selected");
  assert.deepEqual(slice(["src/a.ts"], { maxChars: 49 }).hunks.map((hunk) => hunk.hunkIndex), [0]);
  // A hunk the selection's bound cannot take whole is delivered as a leading slice, exactly as a pass would: new2.ts costs 48 (a 27-character header and three lines of 5, 10 and 6 with their newlines), so 40 and 41 take one line and 42 two.
  assert.deepEqual(slice(["new2.ts"], { maxChars: 40 }).hunks.map((hunk) => [hunk.lines.length, hunk.remainingLines, hunk.offset]), [[1, 2, 0]]);
  assert.deepEqual(slice(["new2.ts"], { maxChars: 41 }).hunks.map((hunk) => [hunk.lines.length, hunk.remainingLines]), [[1, 2]]);
  assert.deepEqual(slice(["new2.ts"], { maxChars: 42 }).hunks.map((hunk) => [hunk.lines.length, hunk.remainingLines]), [[2, 1]]);
  // The hunk count bound applies to the selection too.
  assert.deepEqual(slice(["src/a.ts"], { maxHunks: 1 }).hunks.map((hunk) => hunk.hunkIndex), [0]);
});

test("nextCoveragePass with `paths` skips covered hunks, is null for a selection with nothing to deliver, and leaves the ledger-wide counts unfiltered", () => {
  const c = coverage();
  c.recordHunk("src/a.ts", 0);
  c.recordHunk("gone.ts", 0);
  // A hunk already delivered — by a read, a page or another session — is not delivered twice.
  const selected = c.nextCoveragePass({ ...BOUNDS, paths: new Set(["src/a.ts", "gone.ts", "new2.ts"]) });
  assert.deepEqual(selected.hunks.map((hunk) => [hunk.path, hunk.hunkIndex]), [["src/a.ts", 1], ["new2.ts", 0]]);
  // The chunk's ledger counts describe the whole ledger, as they do without a filter: a slice takes its own numbers from `hunks`.
  assert.deepEqual([selected.hunksTotal, selected.filesTotal, selected.unreadBefore, selected.unreadAfter], [4, 3, 2, 0]);
  // A selection of files that are not in the ledger, of an excluded file, or with every hunk covered, has nothing to deliver.
  assert.equal(coverage().nextCoveragePass({ ...BOUNDS, paths: new Set() }), null);
  assert.equal(coverage().nextCoveragePass({ ...BOUNDS, paths: new Set(["not-in-the-change.ts"]) }), null);
  const excluded = new ChangeCoverage({ files: [{ path: ".env", status: "added", hunks: [{ oldStart: 1, oldLineCount: 1, newStart: 1, newLineCount: 1, header: "@@ -1 +1 @@", lines: ["+x"] }], excluded: true, excludedReason: "secret path" }] });
  assert.equal(excluded.nextCoveragePass({ ...BOUNDS, paths: new Set([".env"]) }), null, "a selection can never deliver an excluded file's body");
  const covered = coverage();
  for (const [path, hunkIndex] of [["src/a.ts", 0], ["src/a.ts", 1], ["gone.ts", 0], ["new2.ts", 0]]) covered.recordHunk(path, hunkIndex);
  assert.equal(covered.nextCoveragePass({ ...BOUNDS, paths: new Set(["src/a.ts"]) }), null);
  // Planning a selection covers nothing, and an unfiltered pass afterwards still sees every hunk the ledger has unread.
  assert.equal(c.counts().hunksCovered, 2);
  assert.deepEqual(c.nextCoveragePass(BOUNDS).hunks.map((hunk) => [hunk.path, hunk.hunkIndex]), [["src/a.ts", 1], ["new2.ts", 0]]);
});

test("hunksUncoveredByReads: a path is uncovered until a head read window intersects one of its hunks", () => {
  const hunks = [{ path: "a.ts", newStart: 10, newLineCount: 5 }]; // new-side lines 10..14
  assert.deepEqual(hunksUncoveredByReads(hunks, []), ["a.ts"]);
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "a.ts", range: { startLine: 1, endLine: 9 } }]), ["a.ts"], "ending one line early misses");
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "a.ts", range: { startLine: 1, endLine: 10 } }]), [], "a read ending on the hunk's first line touches it");
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "a.ts", range: { startLine: 14, endLine: 20 } }]), [], "so does one starting on its last line");
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "a.ts", range: { startLine: 15, endLine: 20 } }]), ["a.ts"]);
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "b.ts", range: { startLine: 1, endLine: 100 } }]), ["a.ts"], "another file's read does not count");
});

test("hunksUncoveredByReads: an open-ended read covers to the end of the file", () => {
  assert.deepEqual(hunksUncoveredByReads([{ path: "a.ts", newStart: 10, newLineCount: 5 }], [{ path: "a.ts", range: { startLine: 10, endLine: null } }]), []);
  assert.deepEqual(hunksUncoveredByReads([{ path: "a.ts", newStart: 10, newLineCount: 5 }], [{ path: "a.ts", range: { startLine: 11, endLine: null } }]), []);
});

test("hunksUncoveredByReads: deletion-only hunks have no head region and are exempt", () => {
  assert.deepEqual(hunksUncoveredByReads([{ path: "gone.ts", newStart: 0, newLineCount: 0 }], []), []);
  // Mixed file: the deleted-side hunk is exempt, the one with new-side lines still asks for its read.
  const hunks = [{ path: "m.ts", newStart: 0, newLineCount: 0 }, { path: "m.ts", newStart: 30, newLineCount: 2 }];
  assert.deepEqual(hunksUncoveredByReads(hunks, []), ["m.ts"]);
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "m.ts", range: { startLine: 30, endLine: 31 } }]), []);
});

test("hunksUncoveredByReads lists each uncovered path once, in first-mention order", () => {
  const hunks = [
    { path: "a.ts", newStart: 1, newLineCount: 2 },
    { path: "b.ts", newStart: 1, newLineCount: 2 },
    { path: "a.ts", newStart: 50, newLineCount: 2 },
    { path: "c.ts", newStart: 1, newLineCount: 2 },
  ];
  assert.deepEqual(hunksUncoveredByReads(hunks, []), ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "a.ts", range: { startLine: 1, endLine: 2 } }]), ["b.ts", "a.ts", "c.ts"], "one hunk read does not cover the file; the path resurfaces at its still-unread hunk");
  assert.deepEqual(hunksUncoveredByReads(hunks, [{ path: "a.ts", range: { startLine: 1, endLine: 2 } }, { path: "a.ts", range: { startLine: 50, endLine: 51 } }]), ["b.ts", "c.ts"]);
  assert.deepEqual(hunksUncoveredByReads([], [{ path: "a.ts", range: { startLine: 1, endLine: 2 } }]), []);
});
