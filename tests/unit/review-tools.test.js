import { test } from "node:test";
import assert from "node:assert/strict";
import { renameSync, rmSync } from "node:fs";
import path from "node:path";
import { buildChangeSet } from "../../dist/changes/change-set.js";
import { applyChangeFilter } from "../../dist/changes/filter.js";
import { readReviewFile, resolveReviewRevision, safeResolve } from "../../dist/tools/context.js";
import {
  createReadCodeTool, createSearchTextTool, createGetChangeTool,
  createFindSymbolTool, createFindCallersTool, createFindCalleesTool, createFindReferencesTool,
} from "../../dist/tools/review-tools.js";
import { createTempGitRepo, git } from "../fixtures/helpers.js";

const codeMap = {
  kind: "degraded", structuralQueries: false,
  searchSymbols: async () => [], callers: async () => [],
  callees: async () => [], dependents: async () => [],
};

async function context(repo, base = "HEAD^", head = "HEAD") {
  return { repoRoot: repo.dir, headCommit: head, changeSet: await buildChangeSet(repo.dir, base, head), codeMap, memory: null };
}

function continuation(text) {
  const match = /(?:^|; |\n)continuation: (.+)/.exec(text);
  assert.ok(match, `missing continuation: ${text}`);
  return JSON.parse(match[1]);
}

function matches(text) {
  return text.split("\n").filter((line) => /^.+:\d+: /.test(line));
}

function body(text) {
  return text.split("\n").filter((line) => /^\s*\d+\| /.test(line)).map((line) => line.replace(/^\s*\d+\| /, ""));
}

test("read_code ignores dirty/index/untracked data and branch movement after change-set construction", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("source.ts", "base evidence\n");
    const base = repo.commit("base");
    git(repo.dir, ["switch", "-q", "-c", "review-branch"]);
    repo.write("source.ts", "reviewed evidence\n");
    const head = repo.commit("review");
    const ctx = await context(repo, base, "review-branch");
    assert.equal(ctx.changeSet.head, "review-branch");
    assert.equal(ctx.changeSet.baseCommit, base);
    assert.equal(ctx.changeSet.headCommit, head);
    repo.write("source.ts", "later branch evidence\n");
    repo.commit("branch advanced");
    git(repo.dir, ["switch", "-q", "main"]);
    repo.write("source.ts", "staged evidence\n");
    git(repo.dir, ["add", "source.ts"]);
    repo.write("source.ts", "dirty evidence\n");
    repo.write("untracked.ts", "untracked evidence\n");
    const read = createReadCodeTool(ctx);
    const result = await read.execute({ path: "source.ts" });
    assert.match(result.text, new RegExp(`revision=head commit=${head}`));
    assert.deepEqual(body(result.text), ["reviewed evidence"]);
    assert.match((await read.execute({ path: "untracked.ts" })).text, /file not found/);
    assert.equal(await resolveReviewRevision(ctx), head);
    assert.deepEqual(await readReviewFile(ctx, "./source.ts"), { path: "source.ts", revision: "head", commit: head, content: "reviewed evidence\n" });
    const search = createSearchTextTool(ctx);
    const searchResult = await search.execute({ pattern: "evidence" });
    assert.deepEqual(matches(searchResult.text), ["source.ts:1: reviewed evidence"]);
    assert.match(searchResult.text, new RegExp(`commit=${head}`));
  } finally { repo.cleanup(); }
});

test("base selects the actual requested base while merge-base selects the old side of a divergent diff", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("shared.ts", "common evidence\n");
    const ancestor = repo.commit("common");
    git(repo.dir, ["switch", "-q", "-c", "feature"]);
    repo.write("shared.ts", "feature evidence\n");
    const head = repo.commit("feature");
    git(repo.dir, ["switch", "-q", "main"]);
    repo.write("shared.ts", "requested base evidence\n");
    repo.write("base-only.ts", "base-only evidence\n");
    const base = repo.commit("base advances independently");
    const ctx = await context(repo, "main", "feature");
    assert.equal(ctx.changeSet.mergeBase, ancestor);
    assert.equal(ctx.changeSet.baseCommit, base);
    assert.equal(ctx.changeSet.headCommit, head);
    assert.deepEqual(ctx.changeSet.files.map((f) => f.path), ["shared.ts"]);
    const read = createReadCodeTool(ctx);
    const search = createSearchTextTool(ctx);
    for (const [revision, commit, text] of [["head", head, "feature evidence"], ["base", base, "requested base evidence"], ["merge-base", ancestor, "common evidence"]]) {
      const result = await read.execute({ path: "shared.ts", revision });
      assert.deepEqual(body(result.text), [text]);
      assert.match(result.text, new RegExp(`revision=${revision} commit=${commit}`));
      const found = await search.execute({ pattern: text, revision });
      assert.deepEqual(matches(found.text), [`shared.ts:1: ${text}`]);
      assert.match(found.text, new RegExp(`revision=${revision} commit=${commit}`));
    }
    git(repo.dir, ["update-ref", "refs/heads/main", ancestor]);
    assert.equal((await readReviewFile(ctx, "shared.ts", "base")).content, "requested base evidence\n");
    const change = (await createGetChangeTool(ctx).execute({})).text;
    assert.match(change, new RegExp(`merge-base ${ancestor} -> head ${head}`));
    assert.match(change, new RegExp(`requested base: ${base}`));
    assert.match(change, /-common evidence/);
    assert.match(change, /\+feature evidence/);
    assert.doesNotMatch(change, /base-only\.ts/);
  } finally { repo.cleanup(); }
});

test("deleted and renamed paths are read explicitly without filesystem or rename fallback", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("old.ts", "rename evidence\n");
    repo.write("removed.ts", "deletion evidence\n");
    repo.commit("before");
    renameSync(path.join(repo.dir, "old.ts"), path.join(repo.dir, "new.ts"));
    rmSync(path.join(repo.dir, "removed.ts"));
    repo.commit("rename and delete");
    const ctx = await context(repo);
    repo.write("old.ts", "dirty old path\n");
    repo.write("removed.ts", "dirty recreated deletion\n");
    const read = createReadCodeTool(ctx);
    for (const file of ["old.ts", "removed.ts"]) {
      assert.match((await read.execute({ path: file })).text, /file not found/);
      assert.doesNotMatch((await read.execute({ path: file, revision: "merge-base" })).text, /ERROR|dirty/);
    }
    assert.match((await read.execute({ path: "new.ts", revision: "base" })).text, /file not found/);
    assert.deepEqual(body((await read.execute({ path: "new.ts" })).text), ["rename evidence"]);
    const change = createGetChangeTool(ctx);
    assert.match((await change.execute({ path: "old.ts" })).text, /renamed from "old\.ts"/);
    assert.match((await change.execute({ path: "removed.ts", hunkIndex: 0 })).text, /-deletion evidence/);
    const search = createSearchTextTool(ctx);
    assert.deepEqual(matches((await search.execute({ pattern: "deletion", revision: "head" })).text), []);
    assert.deepEqual(matches((await search.execute({ pattern: "deletion", revision: "merge-base" })).text), ["removed.ts:1: deletion evidence"]);
    assert.deepEqual(matches((await search.execute({ pattern: "rename", revision: "head" })).text), ["new.ts:1: rename evidence"]);
  } finally { repo.cleanup(); }
});

test("legacy bootstrap contexts retain pinned HEAD reads, including directories and empty files", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("src/a.ts", "bootstrap evidence\n");
    repo.write("empty.ts", "");
    const head = repo.commit("bootstrap");
    const ctx = { repoRoot: repo.dir, headCommit: head, changeSet: { repoRoot: repo.dir, base: head, head, mergeBase: head, files: [], patch: "", churn: 0 }, codeMap, memory: null };
    repo.write("src/a.ts", "dirty bootstrap data\n");
    const read = createReadCodeTool(ctx);
    assert.deepEqual(body((await read.execute({ path: "src/a.ts" })).text), ["bootstrap evidence"]);
    assert.match((await read.execute({ path: "src" })).text, /file not found/);
    assert.match((await read.execute({ path: "empty.ts" })).text, /totalLines: 0/);
    assert.deepEqual(matches((await createSearchTextTool(ctx).execute({ pattern: "evidence" })).text), ["src/a.ts:1: bootstrap evidence"]);
  } finally { repo.cleanup(); }
});

test("read_code pages complete long files and oversized single lines within global bounds", async () => {
  const repo = createTempGitRepo();
  try {
    const lines = Array.from({ length: 550 }, (_, i) => `source line ${i + 1}`);
    const huge = "h".repeat(40_000) + "END";
    repo.write("large.ts", lines.join("\n") + "\n");
    repo.write("huge.ts", huge);
    repo.commit("large files");
    const read = createReadCodeTool(await context(repo));
    const all = [];
    let params = { path: "large.ts" };
    let count = 0;
    do {
      const result = await read.execute(params);
      assert.ok(result.text.length <= 24_000);
      all.push(...body(result.text));
      assert.ok(++count < 10);
      params = continuation(result.text);
    } while (params);
    assert.deepEqual(all, lines);
    assert.equal(count, 3);
    let recovered = "";
    params = { path: "huge.ts" };
    count = 0;
    do {
      const result = await read.execute(params);
      assert.ok(result.text.length <= 24_000);
      recovered += body(result.text).join("");
      params = continuation(result.text);
      assert.ok(++count < 10);
    } while (params);
    assert.equal(recovered, huge);
    const window = await read.execute({ path: "large.ts", startLine: 42, endLine: 44 });
    assert.deepEqual(body(window.text), lines.slice(41, 44));
    assert.equal(continuation(window.text), null);
  } finally { repo.cleanup(); }
});

test("get_change recovers BOTH sides of long hunks and emits concise default navigation", async () => {
  const repo = createTempGitRepo();
  try {
    const old = Array.from({ length: 360 }, (_, i) => `removed_${i + 1}`);
    const added = Array.from({ length: 370 }, (_, i) => `added_${i + 1}`);
    repo.write("long.ts", old.join("\n") + "\n");
    repo.commit("old");
    repo.write("long.ts", added.join("\n") + "\n");
    repo.commit("new");
    const ctx = await context(repo);
    const change = createGetChangeTool(ctx);
    const overview = (await change.execute({})).text;
    assert.ok(overview.length < 2000);
    assert.match(overview, /Hunk bodies omitted/);
    assert.doesNotMatch(overview, /removed_360/);
    assert.match((await change.execute({ path: "long.ts" })).text, /hunkIndex: 0/);
    const recovered = [];
    let params = { path: "long.ts", hunkIndex: 0, offset: 0, limit: 83 };
    let count = 0;
    do {
      const result = await change.execute(params);
      assert.ok(result.text.length <= 24_000);
      recovered.push(...result.text.split("\n").filter((line) => /^[+-](removed_|added_)/.test(line)));
      params = continuation(result.text);
      assert.ok(++count < 20);
    } while (params);
    assert.deepEqual(recovered, [...old.map((s) => `-${s}`), ...added.map((s) => `+${s}`)]);
    assert.ok(recovered.includes("-removed_360"));
    assert.ok(recovered.includes("+added_370"));
  } finally { repo.cleanup(); }
});

test("get_change pages files and hunk indexes and fully recovers oversized diff lines", async () => {
  const repo = createTempGitRepo();
  try {
    const initial = Array.from({ length: 30 }, (_, i) => `stable ${i}`);
    const hugeOld = "-" + "o".repeat(40_000);
    const hugeNew = "+" + "n".repeat(41_000);
    repo.write("multi.ts", initial.join("\n") + "\n");
    repo.write("huge.ts", hugeOld.slice(1) + "\n");
    repo.commit("before");
    const modified = [...initial];
    modified[1] = "changed first";
    modified[25] = "changed last";
    repo.write("multi.ts", modified.join("\n") + "\n");
    repo.write("huge.ts", hugeNew.slice(1) + "\n");
    for (let i = 0; i < 70; i++) repo.write(`files/f${String(i).padStart(2, "0")}.ts`, `new ${i}\n`);
    repo.commit("after");
    const ctx = await context(repo);
    const change = createGetChangeTool(ctx);
    const paths = [];
    let params = { limit: 7 };
    let count = 0;
    do {
      const result = await change.execute(params);
      assert.ok(result.text.length <= 24_000);
      paths.push(...result.text.split("\n").filter((line) => line.startsWith("## ")));
      params = continuation(result.text);
      assert.ok(++count < 20);
    } while (params);
    assert.equal(paths.length, ctx.changeSet.files.length);
    assert.equal(new Set(paths).size, paths.length);
    const first = await change.execute({ path: "multi.ts", limit: 1 });
    assert.match(first.text, /hunkIndex: 0/);
    const second = await change.execute(continuation(first.text));
    assert.match(second.text, /hunkIndex: 1/);
    assert.equal(continuation(second.text), null);
    const chunks = [];
    params = { path: "huge.ts", hunkIndex: 0, limit: 1 };
    count = 0;
    do {
      const result = await change.execute(params);
      assert.ok(result.text.length <= 24_000);
      const lines = result.text.split("\n");
      const firstBodyLine = lines.findIndex((line) => line.startsWith("raw diff lines:")) + 1;
      const endBody = lines.findIndex((line) => line.startsWith("truncated:"));
      chunks.push(lines.slice(firstBodyLine, endBody).join(""));
      params = continuation(result.text);
      assert.ok(++count < 20);
    } while (params);
    assert.equal(chunks.join(""), hugeOld + hugeNew);
  } finally { repo.cleanup(); }
});

test("search_text honors literal, ERE, glob, matching-line counts and bounded continuation", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("top.ts", "token token\nneedle.value\nneedleXvalue\n--flag\n");
    repo.write("src/a.ts", "token\n");
    repo.write("src/deep/b.ts", "token\n");
    repo.write("src/a.js", "token\n");
    repo.write("notes.txt", "token\n");
    repo.write("colon:name.ts", "colon-only\n");
    repo.write("line\nname.ts", "newline-only\n");
    repo.write("binary.ts", "token\0binary");
    repo.commit("search fixtures");
    for (const setting of ["grep.column", "grep.heading", "grep.break"]) git(repo.dir, ["config", setting, "true"]);
    const search = createSearchTextTool(await context(repo));
    const literal = await search.execute({ pattern: "needle.value", glob: "*.ts" });
    assert.deepEqual(matches(literal.text), ["top.ts:2: needle.value"]);
    const regex = await search.execute({ pattern: "needle.value", isRegex: true, glob: "*.ts" });
    assert.deepEqual(matches(regex.text), ["top.ts:2: needle.value", "top.ts:3: needleXvalue"]);
    assert.deepEqual(matches((await search.execute({ pattern: "--flag" })).text), ["top.ts:4: --flag"]);
    for (const [glob, expected] of [
      ["*.ts", ["src/a.ts:1: token", "src/deep/b.ts:1: token", "top.ts:1: token token"]],
      ["src/*.ts", ["src/a.ts:1: token"]],
      ["src/**/*.ts", ["src/a.ts:1: token", "src/deep/b.ts:1: token"]],
      ["src/[a-z].?s", ["src/a.js:1: token", "src/a.ts:1: token"]],
      ["!*.ts", ["notes.txt:1: token", "src/a.js:1: token"]],
    ]) {
      assert.deepEqual(matches((await search.execute({ pattern: "token", glob })).text), expected, glob);
    }
    const all = [];
    let params = { pattern: "token", glob: "*.ts", limit: 1 };
    let count = 0;
    do {
      const result = await search.execute(params);
      assert.ok(result.text.length <= 24_000);
      assert.match(result.text, /returned: 1/);
      all.push(...matches(result.text));
      params = continuation(result.text);
      if (params) assert.match(result.text, /matchingLines: >=\d+;.*truncated: true/);
      else assert.match(result.text, /matchingLines: 3;.*truncated: false/);
      assert.ok(++count < 10);
    } while (params);
    assert.equal(all.length, 3);
    assert.equal(new Set(all).size, 3);
    assert.match((await search.execute({ pattern: "no such match" })).text, /matchingLines: 0; returned: 0/);
    assert.deepEqual(matches((await search.execute({ pattern: "colon-only" })).text), ["colon:name.ts:1: colon-only"]);
    assert.match((await search.execute({ pattern: "newline-only" })).text, /"line\\nname\.ts":1: newline-only/);
  } finally { repo.cleanup(); }
});

test("search_text caps counts globally, handles huge lines, and exposes recoverable next offsets", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("many.ts", Array.from({ length: 125 }, (_, i) => `token ${i}`).join("\n") + "\n");
    repo.write("wide.ts", "x".repeat(200_000) + "tailneedle\n");
    for (let i = 0; i < 100; i++) repo.write(`${"p".repeat(200)}/${"q".repeat(200)}/${i}.ts`, "pathneedle " + "s".repeat(230) + "\n");
    repo.commit("large search");
    const search = createSearchTextTool(await context(repo));
    const first = await search.execute({ pattern: "token", limit: 500 });
    assert.equal(matches(first.text).length, 50);
    assert.match(first.text, /matchingLines: >=51/);
    const second = await search.execute(continuation(first.text));
    assert.equal(matches(second.text).length, 50);
    const third = await search.execute(continuation(second.text));
    assert.equal(matches(third.text).length, 25);
    assert.match(third.text, /matchingLines: 125/);
    assert.equal(continuation(third.text), null);
    const huge = await search.execute({ pattern: "tailneedle" });
    assert.equal(matches(huge.text).length, 1);
    assert.ok(huge.text.length < 2000);
    assert.match(huge.text, /Line previews are capped/);
    const wideMatches = [];
    let params = { pattern: "pathneedle" };
    let pages = 0;
    do {
      const wide = await search.execute(params);
      assert.ok(wide.text.length <= 24_000);
      wideMatches.push(...matches(wide.text));
      params = continuation(wide.text);
      assert.ok(++pages < 10);
    } while (params);
    assert.equal(wideMatches.length, 100);
    assert.equal(new Set(wideMatches).size, 100);
    assert.ok(pages > 2);
  } finally { repo.cleanup(); }
});

test("tool validation rejects invalid numeric, revision, regex and path parameters", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("src/a.ts", "ok\n");
    repo.commit("fixture");
    const ctx = await context(repo);
    const read = createReadCodeTool(ctx), search = createSearchTextTool(ctx), change = createGetChangeTool(ctx);
    for (const invalidPath of ["", ".", "..", "../a.ts", "src/..", "src/../src/a.ts", "/etc/passwd", "C:\\secret", "C:secret", "src\\..\\a.ts", "src/a\0.ts"]) {
      assert.equal(safeResolve(repo.dir, invalidPath), null, invalidPath);
      assert.match((await read.execute({ path: invalidPath })).text, /ERROR/, invalidPath);
      assert.match((await change.execute({ path: invalidPath })).text, /ERROR/, invalidPath);
      assert.match((await search.execute({ pattern: "ok", glob: invalidPath })).text, /ERROR/, invalidPath);
      await assert.rejects(readReviewFile(ctx, invalidPath), /invalid/);
    }
    assert.equal(safeResolve(repo.dir, "./src//a.ts"), path.join(repo.dir, "src/a.ts"));
    assert.equal(safeResolve(repo.dir, "..valid.ts"), path.join(repo.dir, "..valid.ts"));
    for (const params of [
      {}, { path: 5 }, { path: "src/a.ts", revision: "HEAD" },
      { path: "src/a.ts", startLine: 0 }, { path: "src/a.ts", startLine: 1.1 },
      { path: "src/a.ts", startLine: "1" }, { path: "src/a.ts", endLine: NaN },
      { path: "src/a.ts", startLine: 2, endLine: 1 }, { path: "src/a.ts", startLine: 10 },
      { path: "src/a.ts", charOffset: 100 }, { path: "src/a.ts", charOffset: -1 },
    ]) assert.match((await read.execute(params)).text, /ERROR/, JSON.stringify(params));
    for (const params of [
      {}, { pattern: "" }, { pattern: "a\nb" }, { pattern: "a\0b" },
      { pattern: "[", isRegex: true }, { pattern: "a", isRegex: "true" },
      { pattern: "a", revision: "HEAD" }, { pattern: "a", limit: 0 },
      { pattern: "a", limit: Infinity }, { pattern: "a", offset: -1 },
      { pattern: "a", offset: 0.5 }, { pattern: "a", glob: 42 },
    ]) assert.match((await search.execute(params)).text, /ERROR/, JSON.stringify(params));
    for (const params of [
      { hunkIndex: 0 }, { charOffset: 0 }, { limit: 0 }, { offset: -1 },
      { limit: 0.5 }, { path: "src/a.ts", hunkIndex: 999 },
      { path: "src/a.ts", hunkIndex: 0, offset: 999 }, { path: "src/a.ts", offset: 999 },
      { path: "src/a.ts", hunkIndex: 0, charOffset: 999 },
    ]) assert.match((await change.execute(params)).text, /ERROR/, JSON.stringify(params));
    await assert.rejects(resolveReviewRevision(ctx, "HEAD"), /revision/);
  } finally { repo.cleanup(); }
});

test("all structural results clearly label unpinned navigation-only provenance", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("a.ts", "old snapshot\n");
    repo.commit("fixture");
    const ctx = await context(repo);
    const symbol = { qualifiedName: "dirtySymbol", kind: "function", filePath: "dirty-only.ts", startLine: 99 };
    ctx.codeMap = { ...codeMap, kind: "structural", searchSymbols: async () => [symbol], callers: async () => [symbol], callees: async () => [symbol], dependents: async () => [symbol] };
    for (const tool of [createFindSymbolTool(ctx), createFindCallersTool(ctx), createFindCalleesTool(ctx), createFindReferencesTool(ctx)]) {
      const result = await tool.execute({ query: "dirty", symbol: "dirtySymbol" });
      assert.match(result.text, /provenance: unpinned/);
      assert.match(result.text, /navigation only, not evidence of the reviewed snapshot/);
      assert.match(result.text, /read_code/);
      assert.match(result.text, /dirtySymbol/);
    }
    ctx.codeMap = codeMap;
    assert.match((await createFindSymbolTool(ctx).execute({ query: "missing" })).text, /unpinned.*\nNo results/);
  } finally { repo.cleanup(); }
});

test("find_* descriptions lead with the use case, keep provenance caveats, and carry prompt snippets (#68)", () => {
  const ctx = { repoRoot: "/unused", codeMap };
  const useCase = {
    find_symbol: /qualified name/,
    find_callers: /call sites|who-calls-this/,
    find_callees: /callees/,
    find_references: /callers and dependents/,
  };
  for (const factory of [createFindSymbolTool, createFindCallersTool, createFindCalleesTool, createFindReferencesTool]) {
    const tool = factory(ctx);
    assert.ok(tool.promptSnippet, `${tool.name} needs a prompt snippet for system-prompt visibility`);
    assert.match(tool.promptSnippet, /read_code|find_/);
    assert.match(tool.description, useCase[tool.name], `${tool.name} description must state its use case`);
    assert.ok(tool.description.indexOf("unpinned structural index") > tool.description.search(useCase[tool.name]),
      `${tool.name} caveat must follow the use case, not replace it`);
    assert.match(tool.description, /read_code/);
  }
});

test("coverage observers: read_code fires with the clamped window; get_change fires when raw hunk lines reach the session (coverage ledger)", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("source.ts", "one\nthree\nfive\nseven\n");
    repo.commit("base");
    repo.write("source.ts", "one\ntwo\nthree\nfive\nsix\nseven\neight\n");
    repo.commit("head change");
    const reads = [];
    const hunks = [];
    const ctx = {
      ...(await context(repo)),
      readObserver: (p, revision, range) => reads.push({ path: p, revision, range }),
      hunkObserver: (p, hunkIndex) => hunks.push({ path: p, hunkIndex }),
    };
    const read = createReadCodeTool(ctx);
    // Whole-file page, then a bounded window, then a miss. readReviewFile
    // fires the range-less availability event; read_code adds the window.
    await read.execute({ path: "source.ts" });
    await read.execute({ path: "source.ts", startLine: 2, endLine: 3 });
    await read.execute({ path: "missing.ts" });
    await read.execute({ path: "source.ts", revision: "base" });
    assert.deepEqual(reads, [
      { path: "source.ts", revision: "head", range: undefined },
      { path: "source.ts", revision: "head", range: { startLine: 1, endLine: 7 } },
      { path: "source.ts", revision: "head", range: undefined },
      { path: "source.ts", revision: "head", range: { startLine: 2, endLine: 3 } },
      { path: "source.ts", revision: "base", range: undefined },
      { path: "source.ts", revision: "base", range: { startLine: 1, endLine: 4 } },
    ]);

    const change = createGetChangeTool(ctx);
    // The overview and the hunk-index listing both inline this small file's
    // single hunk, so each is a read of it — the session got the raw lines.
    await change.execute({});
    await change.execute({ path: "source.ts" });
    assert.deepEqual(hunks, [{ path: "source.ts", hunkIndex: 0 }, { path: "source.ts", hunkIndex: 0 }]);
    // The path+hunkIndex raw-lines page is the explicit form of the same read.
    await change.execute({ path: "source.ts", hunkIndex: 0 });
    assert.deepEqual(hunks, [{ path: "source.ts", hunkIndex: 0 }, { path: "source.ts", hunkIndex: 0 }, { path: "source.ts", hunkIndex: 0 }]);
    await change.execute({ path: "source.ts", hunkIndex: 9 });
    assert.deepEqual(hunks, [{ path: "source.ts", hunkIndex: 0 }, { path: "source.ts", hunkIndex: 0 }, { path: "source.ts", hunkIndex: 0 }]);
  } finally {
    repo.cleanup();
  }
});

test("coverage observers: read_code credits only the lines actually returned (dogfood F-120)", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("big.ts", "seed\n");
    repo.commit("base");
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
    repo.write("big.ts", `${lines.join("\n")}\n`);
    repo.commit("grow");
    const reads = [];
    const ctx = {
      ...(await context(repo)),
      readObserver: (p, revision, range) => reads.push({ path: p, revision, range }),
    };
    const read = createReadCodeTool(ctx);
    // Default whole-file request: read_code returns one 240-line page, so
    // only that page is a read — not the requested 300-line window.
    await read.execute({ path: "big.ts" });
    const last = reads.at(-1);
    assert.deepEqual(last.range, { startLine: 1, endLine: 240 });
    // A call that returns nothing must not credit any window.
    const rangedBefore = reads.filter((r) => r.range !== undefined).length;
    await read.execute({ path: "big.ts", startLine: 5, charOffset: 999999 });
    await read.execute({ path: "big.ts", startLine: 5000 });
    assert.equal(reads.filter((r) => r.range !== undefined).length, rangedBefore);
  } finally {
    repo.cleanup();
  }
});

// One file whose diff has one hunk per spec, kept apart by unchanged lines.
// `removed`/`added` count changed lines and `width` pads every added one —
// how a fixture reaches a get_change listing's 4,000-character body cap
// without exceeding its 80-line inline budget, or the reverse.
function changedFile(specs, tag, gap = 10) {
  const before = [];
  const after = [];
  let n = 0;
  const context = () => {
    for (let k = 0; k < gap; k++) {
      const line = `context line ${++n}`;
      before.push(line);
      after.push(line);
    }
  };
  for (const [hunk, { removed = 0, added = 0, width = 0 }] of specs.entries()) {
    context();
    for (let k = 0; k < removed; k++) before.push(`removed ${tag} hunk ${hunk} line ${k}`);
    for (let k = 0; k < added; k++) after.push(`added ${tag} hunk ${hunk} line ${k}${"w".repeat(width)}`);
  }
  context();
  return { before: before.join("\n") + "\n", after: after.join("\n") + "\n" };
}

/** Commit the `before` side of every file, then its `after` side; a file without `before` is added. */
function commitHistory(repo, files) {
  for (const [file, content] of Object.entries(files)) if (content.before) repo.write(file, content.before);
  repo.commit("base");
  for (const [file, content] of Object.entries(files)) repo.write(file, content.after);
  repo.commit("head");
}

test("coverage observers: the file overview fires once per hunk of every file whose diff it inlines (coverage ledger)", async () => {
  const repo = createTempGitRepo();
  try {
    const a = changedFile([{ removed: 1, added: 1 }, { removed: 1, added: 2 }], "a");
    const b = changedFile([{ added: 1 }], "b");
    commitHistory(repo, { "a.ts": a, "b.ts": { after: b.after } });
    const hunks = [];
    const ctx = {
      ...(await context(repo)),
      hunkObserver: (path, hunkIndex) => hunks.push({ path, hunkIndex }),
    };
    const change = createGetChangeTool(ctx);
    assert.deepEqual(ctx.changeSet.files.map((f) => f.hunks.length), [2, 1]);
    const overview = (await change.execute({})).text;
    // Precondition: the raw lines of both files reached the session inside
    // this one overview — every hunk of a.ts together, then the new file.
    assert.match(overview, /^-removed a hunk 0 line 0$/m);
    assert.match(overview, /^\+added a hunk 1 line 1$/m);
    assert.match(overview, /^\+added b hunk 0 line 0$/m);
    assert.deepEqual(hunks, [
      { path: "a.ts", hunkIndex: 0 },
      { path: "a.ts", hunkIndex: 1 },
      { path: "b.ts", hunkIndex: 0 },
    ]);
    // A paged overview counts a file on the page that carries its body.
    hunks.length = 0;
    const first = await change.execute({ limit: 1 });
    assert.deepEqual(hunks, [{ path: "a.ts", hunkIndex: 0 }, { path: "a.ts", hunkIndex: 1 }]);
    const second = await change.execute(continuation(first.text));
    assert.match(second.text, /^\+added b hunk 0 line 0$/m);
    assert.deepEqual(hunks, [
      { path: "a.ts", hunkIndex: 0 },
      { path: "a.ts", hunkIndex: 1 },
      { path: "b.ts", hunkIndex: 0 },
    ]);
  } finally {
    repo.cleanup();
  }
});

test("coverage observers: a file the overview cannot inline never fires (coverage ledger)", async () => {
  const repo = createTempGitRepo();
  try {
    commitHistory(repo, {
      "a-many.ts": changedFile(Array.from({ length: 11 }, () => ({ added: 1 })), "many"),
      "b-small.ts": changedFile([{ removed: 1, added: 1 }, { removed: 1, added: 1 }], "small"),
      "c-fifty.ts": changedFile([{ added: 39 }], "first"),
      "d-fifty.ts": changedFile([{ added: 39 }], "second"),
      "e-wide.ts": changedFile([{ added: 2, width: 2100 }], "wide"),
    });
    const hunks = [];
    const ctx = {
      ...(await context(repo)),
      hunkObserver: (path, hunkIndex) => hunks.push({ path, hunkIndex }),
    };
    const change = createGetChangeTool(ctx);
    // hunks per file, then diff lines per file.
    assert.deepEqual(
      ctx.changeSet.files.map((f) => [f.hunks.length, f.hunks.reduce((sum, h) => sum + h.lines.length, 0)]),
      [[11, 77], [2, 16], [1, 45], [1, 45], [1, 8]],
    );
    const overview = (await change.execute({})).text;
    assert.match(overview, /^\+added small hunk 1 line 0$/m);
    assert.match(overview, /^\+added first hunk 0 line 38$/m);
    assert.match(overview, /Hunk bodies omitted/);
    // Each omitted file is barred by a different rule, in path order: the
    // 10-hunk cap, the 80-line inline budget the whole page shares (45 lines
    // fit alone, but not after b-small and c-fifty spent 61), and the
    // 4,000-character body cap.
    for (const raw of ["+added many hunk 0 line 0", "+added second hunk 0 line 0", "+added wide hunk 0 line 0"]) {
      assert.ok(!overview.includes(raw), `${raw} must not be inlined`);
    }
    assert.deepEqual(hunks, [
      { path: "b-small.ts", hunkIndex: 0 },
      { path: "b-small.ts", hunkIndex: 1 },
      { path: "c-fifty.ts", hunkIndex: 0 },
    ]);
  } finally {
    repo.cleanup();
  }
});

test("coverage observers: the hunk-index listing fires exactly for the hunks whose body it inlines (coverage ledger)", async () => {
  const repo = createTempGitRepo();
  try {
    commitHistory(repo, {
      "wide.ts": changedFile([
        { removed: 1, added: 1 },
        { removed: 1, added: 2, width: 2100 },
        { removed: 1, added: 30 },
        { removed: 1, added: 90 },
      ], "wide"),
    });
    const hunks = [];
    const ctx = {
      ...(await context(repo)),
      hunkObserver: (path, hunkIndex) => hunks.push({ path, hunkIndex }),
    };
    const change = createGetChangeTool(ctx);
    const added = (hunkIndex) => ctx.changeSet.files[0].hunks[hunkIndex].lines.find((line) => line.startsWith("+"));
    const listing = (await change.execute({ path: "wide.ts" })).text;
    // Hunk 1 exceeds the 4,000-character body cap and hunk 3 the inline line
    // budget: both are listed as bare headers, hunks 0 and 2 with their raw lines.
    assert.ok(listing.includes(added(0)) && listing.includes(added(2)));
    assert.ok(!listing.includes(added(1)) && !listing.includes(added(3)));
    assert.match(listing, /Hunk bodies omitted/);
    assert.deepEqual(hunks, [{ path: "wide.ts", hunkIndex: 0 }, { path: "wide.ts", hunkIndex: 2 }]);
    // Alone on its own page a hunk gets the full inline budget: hunk 1 stays
    // body-less (characters), hunk 2 is still inlined, hunk 3 stays body-less
    // (lines). Only the inlined one fires.
    for (const [hunkIndex, fires] of [[1, false], [2, true], [3, false]]) {
      hunks.length = 0;
      const page = await change.execute({ path: "wide.ts", offset: hunkIndex, limit: 1 });
      assert.equal(page.text.includes(added(hunkIndex)), fires, `hunk ${hunkIndex} inlined`);
      assert.deepEqual(hunks, fires ? [{ path: "wide.ts", hunkIndex }] : []);
    }
  } finally {
    repo.cleanup();
  }
});

test("coverage observers: explicit path+hunkIndex paging still fires on every page that returns raw lines (coverage ledger)", async () => {
  const repo = createTempGitRepo();
  try {
    commitHistory(repo, { "long.ts": changedFile([{ added: 300 }], "long") });
    const hunks = [];
    const ctx = {
      ...(await context(repo)),
      hunkObserver: (path, hunkIndex) => hunks.push({ path, hunkIndex }),
    };
    const change = createGetChangeTool(ctx);
    const total = ctx.changeSet.files[0].hunks[0].lines.length;
    const firedAfterPage = [];
    let params = { path: "long.ts", hunkIndex: 0, limit: 100 };
    let pages = 0;
    do {
      const result = await change.execute(params);
      firedAfterPage.push(hunks.length);
      pages += 1;
      params = continuation(result.text);
      assert.ok(pages < 10);
    } while (params);
    assert.deepEqual(firedAfterPage, Array.from({ length: Math.ceil(total / 100) }, (_, index) => index + 1));
    // A page past the end of the hunk throws and fires nothing.
    assert.match((await change.execute({ path: "long.ts", hunkIndex: 0, offset: total + 1 })).text, /ERROR/);
    assert.equal(hunks.length, pages);
    assert.ok(hunks.every((h) => h.path === "long.ts" && h.hunkIndex === 0));
  } finally {
    repo.cleanup();
  }
});

test("coverage observers: a change-filter-excluded file never fires from any get_change channel (coverage ledger)", async () => {
  const repo = createTempGitRepo("pir-coverage-secret-");
  try {
    repo.write("src/app.ts", "const token = readEnv();\n");
    repo.write(".env", "API_TOKEN=COVERAGE-SECRET-VALUE\n");
    repo.commit("base");
    repo.write("src/app.ts", "const token = readEnv()!;\n");
    repo.write(".env", "API_TOKEN=COVERAGE-SECRET-VALUE-2\n");
    repo.commit("head");
    const base = await context(repo);
    // The real flow filters the change set in findIssues before the tools see
    // it; mirror that so the listings face the hunks they would in a run.
    const filtered = applyChangeFilter(base.changeSet);
    const secret = filtered.files.find((f) => f.path === ".env");
    assert.equal(secret.excluded, true);
    assert.deepEqual(secret.hunks, []);
    const hunks = [];
    const ctx = {
      ...base,
      changeSet: filtered,
      hunkObserver: (path, hunkIndex) => hunks.push({ path, hunkIndex }),
    };
    const change = createGetChangeTool(ctx);
    // The overview lists the secret as metadata only; the small source file
    // beside it is inlined, and it alone is a read.
    const overview = (await change.execute({})).text;
    assert.match(overview, /"\.env" \[modified\].*excluded from diff review: secret path/);
    assert.doesNotMatch(overview, /COVERAGE-SECRET-VALUE/);
    assert.match(overview, /^\+const token = readEnv\(\)!;$/m);
    assert.deepEqual(hunks, [{ path: "src/app.ts", hunkIndex: 0 }]);
    // Its hunk-index listing has no hunk to inline and explicit paging is
    // refused at the tool boundary: neither fires.
    assert.match((await change.execute({ path: ".env" })).text, /entries: 0; returned: 0/);
    assert.match((await change.execute({ path: ".env", hunkIndex: 0 })).text, /was excluded from diff review/);
    assert.deepEqual(hunks, [{ path: "src/app.ts", hunkIndex: 0 }]);
  } finally {
    repo.cleanup();
  }
});

test("coverage observers: a listing body the page budget hands to the next page never fires (coverage ledger)", async () => {
  const repo = createTempGitRepo();
  try {
    // Three 20-line hunks of ~3,900 characters — the most the 80-line inline
    // budget and the 4,000-character body cap admit together — leave the
    // fourth hunk free to land the listing exactly one character under the
    // page budget: its body then passes the inline test while the entry
    // fails the push test, so the session gets three entries, not four.
    commitHistory(repo, {
      "wide.ts": changedFile([{ added: 14, width: 250 }, { added: 14, width: 250 }, { added: 14, width: 250 }, { added: 14 }], "wide"),
    });
    const hunks = [];
    const ctx = {
      ...(await context(repo)),
      hunkObserver: (path, hunkIndex) => hunks.push({ path, hunkIndex }),
    };
    const change = createGetChangeTool(ctx);
    const hunk = ctx.changeSet.files[0].hunks[3];
    assert.deepEqual(ctx.changeSet.files[0].hunks.map((h) => h.lines.length), [20, 20, 20, 20]);
    // The listing's fixed text is measured, not re-derived: `used` is the
    // listing's own character counter after three pushes — the three-entry
    // page up to the newline before its footer — and `label` the fourth
    // entry's two header lines, read off a page that lists that hunk alone.
    const used = (await change.execute({ path: "wide.ts", limit: 3 })).text.indexOf("\nentries:");
    assert.deepEqual(hunks, [0, 1, 2].map((hunkIndex) => ({ path: "wide.ts", hunkIndex })));
    const alone = (await change.execute({ path: "wide.ts", offset: 3 })).text;
    const entryStart = alone.indexOf("\nhunkIndex: 3; ") + 1;
    const hintStart = alone.indexOf("\nget_change: ", entryStart) + 1;
    const label = alone.indexOf("\n", hintStart) - entryStart;
    hunks.length = 0;
    // Inline test: used + label + body < 16,000. Push test: used + label +
    // 1 + body + 1 <= 16,000. Exactly one body length passes the first and
    // fails the second. The commit fixed every other number the page prints,
    // so the body is fitted to them in place instead of rebuilding the repo.
    const body = 16_000 - 1 - used - label;
    assert.ok(body <= 4000 && hunk.lines.length <= 80 - 3 * 20, "the fourth hunk must be inlinable by its own numbers");
    const contextChars = hunk.lines.filter((line) => !line.startsWith("+")).join("\n").length + 1;
    const padding = body - contextChars - 13 - 14;
    const each = Math.floor(padding / 14);
    hunk.lines = [
      ...hunk.lines.filter((line) => !line.startsWith("+")),
      ...Array.from({ length: 13 }, () => `+${"x".repeat(each)}`),
      `+${"x".repeat(padding - 13 * each)}`,
    ];
    assert.equal(hunk.lines.join("\n").length, body);
    const page = await change.execute({ path: "wide.ts" });
    assert.match(page.text, /returned: 3; offset: 0; truncated: true/);
    assert.deepEqual(continuation(page.text), { path: "wide.ts", offset: 3, limit: 20 });
    assert.ok(!page.text.includes("+xxxxxxxxxx"), "the dropped body must not reach the session");
    assert.deepEqual(hunks, [0, 1, 2].map((hunkIndex) => ({ path: "wide.ts", hunkIndex })));
    // The same body is a read on the page that actually returns it.
    const next = await change.execute(continuation(page.text));
    assert.ok(next.text.includes(`+${"x".repeat(each)}`));
    assert.deepEqual(hunks, [0, 1, 2, 3].map((hunkIndex) => ({ path: "wide.ts", hunkIndex })));
  } finally {
    repo.cleanup();
  }
});

test("Change-mode filter dogfood F-177: the change-mode secret guard covers read_code and search_text", async () => {
  const repo = createTempGitRepo("pir-secret-guard-");
  try {
    repo.write("src/app.ts", "const token = readEnv();\n");
    repo.write(".env", "API_TOKEN=SECRET-GUARD-VALUE\n");
    repo.write(".env.example", "API_TOKEN=your-token-here\n");
    repo.commit("base");
    repo.write("src/app.ts", "const token = readEnv()!;\n");
    repo.write(".env", "API_TOKEN=SECRET-GUARD-VALUE-2\n");
    repo.commit("head");
    const base = await context(repo);
    assert.deepEqual(base.changeSet.files.map((f) => f.path), [".env", "src/app.ts"]);

    // Change mode: the gate is not just a diff-body property — the pinned read
    // channels refuse the secret path on every revision.
    const guarded = { ...base, blockSecretPaths: true };
    for (const revision of ["head", "base", "merge-base"]) {
      const read = await createReadCodeTool(guarded).execute({ path: ".env", revision });
      assert.match(read.text, /excluded from this review/, `read_code ${revision} must refuse .env`);
      assert.match(read.text, /never sent to a model/);
      assert.doesNotMatch(read.text, /SECRET-GUARD-VALUE/);
    }
    // A direct chokepoint call is refused too (collector evidence reads).
    await assert.rejects(readReviewFile(guarded, ".env"), /excluded from this review/);
    // grep results drop secret-path records, and a glob aimed at the file
    // yields nothing rather than its content.
    const search = createSearchTextTool(guarded);
    const byValue = await search.execute({ pattern: "SECRET-GUARD-VALUE" });
    assert.match(byValue.text, /No matches\./);
    assert.doesNotMatch(byValue.text, /SECRET-GUARD-VALUE/);
    const byGlob = await search.execute({ pattern: "API_TOKEN", glob: ".env" });
    assert.match(byGlob.text, /No matches\./);
    assert.doesNotMatch(byGlob.text, /SECRET-GUARD-VALUE/);
    // The exemption stays readable, and normal sources are unaffected.
    assert.match((await createReadCodeTool(guarded).execute({ path: ".env.example" })).text, /your-token-here/);
    assert.match((await search.execute({ pattern: "readEnv" })).text, /src\/app\.ts:1: /);

    // Audit (no guard) is byte-identical to before: .env is readable there.
    assert.match((await createReadCodeTool(base).execute({ path: ".env", revision: "base" })).text, /SECRET-GUARD-VALUE/);
    assert.match((await createSearchTextTool(base).execute({ pattern: "API_TOKEN" })).text, /\.env:1: /);
  } finally {
    repo.cleanup();
  }
});
test("Change-mode filter dogfood F-183: a secret renamed away stays unreadable at its new name", async () => {
  const repo = createTempGitRepo("pir-secret-rename-");
  try {
    repo.write("src/app.ts", "const token = readEnv();\n");
    repo.write(".env", "API_TOKEN=SECRET-RENAME-VALUE\n");
    repo.commit("base");
    repo.write("src/app.ts", "const token = readEnv()!;\n");
    renameSync(path.join(repo.dir, ".env"), path.join(repo.dir, "config-app.txt"));
    repo.commit("head");
    const base = await context(repo);
    // The real flow filters the change set in findIssues before the tools see
    // it; mirror that so the exclusion and the read guard face the same set.
    const filtered = applyChangeFilter(base.changeSet);
    const renamed = filtered.files.find((f) => f.path === "config-app.txt");
    assert.ok(renamed, `rename not detected: ${JSON.stringify(filtered.files.map((f) => [f.path, f.oldPath]))}`);
    assert.equal(renamed.oldPath, ".env");
    assert.equal(renamed.excluded, true, "the diff gate excludes the renamed secret");

    // Change mode: the read channels must not launder the exclusion. Before
    // F-183 they checked only the requested name, so the new path leaked.
    const guarded = { ...base, changeSet: filtered, blockSecretPaths: true };
    for (const revision of ["head", "base"]) {
      const read = await createReadCodeTool(guarded).execute({ path: "config-app.txt", revision });
      assert.match(read.text, /excluded from this review/, `read_code ${revision} must refuse the renamed secret`);
      assert.doesNotMatch(read.text, /SECRET-RENAME-VALUE/);
    }
    await assert.rejects(readReviewFile(guarded, "config-app.txt"), /excluded from this review/);
    const search = createSearchTextTool(guarded);
    const byValue = await search.execute({ pattern: "SECRET-RENAME-VALUE" });
    assert.match(byValue.text, /No matches\./);
    assert.doesNotMatch(byValue.text, /SECRET-RENAME-VALUE/);

    // Audit (no guard) still reads it, exactly as before this change.
    assert.match((await createReadCodeTool(base).execute({ path: "config-app.txt", revision: "head" })).text, /SECRET-RENAME-VALUE/);
  } finally {
    repo.cleanup();
  }
});
