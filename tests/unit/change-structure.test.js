import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChangeStructure, changedSymbolExtents, DEFAULT_CHANGE_STRUCTURE_OPTIONS } from "../../dist/core/change-structure.js";

const sym = (name, kind, startLine) => ({ name, kind, startLine });

function hunk(newStart, newLineCount) {
  return { newStart, newLineCount, oldStart: newStart, oldLineCount: newLineCount, header: `@@ -${newStart},${newLineCount} +${newStart},${newLineCount} @@`, lines: [] };
}

function file(path, ...hunks) {
  return { path, status: "modified", hunks, additions: 0, deletions: 0, language: "ts" };
}

function changeSet(...files) {
  return { repoRoot: "/repo", base: "base", head: "head", mergeBase: "base", patch: "", churn: 0, files };
}

/** A caller row as the codegraph adapter returns it. */
const row = (name, filePath, startLine, callLine) => ({ name, qualifiedName: name, kind: "function", filePath, startLine, ...(callLine === undefined ? {} : { callLine }) });

/**
 * A structural provider as an object literal. `maps` is path → symbols (a
 * path missing from it is not indexed); `relations` is `symbol@file`, or a
 * bare `symbol`, → caller rows. Every call is recorded.
 */
function fakeCodeMap({ maps = {}, relations = {}, fileSymbols, callers: callersHook } = {}) {
  const calls = { fileSymbols: [], callers: [] };
  return {
    kind: "codegraph",
    structuralQueries: true,
    calls,
    async status() { throw new Error("not used"); },
    async ensureSynced() { throw new Error("not used"); },
    async searchSymbols() { return []; },
    async callees() { return []; },
    async dependents() { return []; },
    async affectedTests() { return { changedFiles: [], affectedTests: [] }; },
    async fileOverview() { return []; },
    async fileSymbols(path) {
      calls.fileSymbols.push(path);
      // A hook's undefined falls through to the default answer for `path`.
      const hooked = fileSymbols ? await fileSymbols(path) : undefined;
      if (hooked !== undefined) return hooked;
      const symbols = maps[path];
      return symbols ? { path, indexed: true, symbols, usedBy: [] } : { path, indexed: false, symbols: [], usedBy: [] };
    },
    async callers(symbol, opts) {
      calls.callers.push({ symbol, opts });
      if (callersHook) return callersHook(symbol, opts);
      // Own properties only: "constructor" is an inherited key of a plain object.
      const pinned = `${symbol}@${opts.file}`;
      if (Object.hasOwn(relations, pinned)) return relations[pinned];
      return Object.hasOwn(relations, symbol) ? relations[symbol] : [];
    },
  };
}

const names = (structure) => structure.context.files.map((entry) => [entry.path, entry.symbols.map((symbol) => symbol.name)]);

// ---------------------------------------------------------------------------
// Extents (pure)
// ---------------------------------------------------------------------------

test("extents: the default extent runs to the line before the next symbol; the last symbol runs to lastLine", () => {
  assert.deepEqual(changedSymbolExtents([sym("a", "function", 10), sym("b", "function", 20), sym("c", "function", 30)], 45), [
    { name: "a", kind: "function", startLine: 10, endLine: 19 },
    { name: "b", kind: "function", startLine: 20, endLine: 29 },
    { name: "c", kind: "function", startLine: 30, endLine: 45 },
  ]);
  // A one-symbol file is one extent to the end of the changed region.
  assert.deepEqual(changedSymbolExtents([sym("only", "function", 3)], 9), [{ name: "only", kind: "function", startLine: 3, endLine: 9 }]);
  assert.deepEqual(changedSymbolExtents([], 9), []);
});

test("extents: a container runs past its flat members, and a member still ends where the container does", () => {
  // The recorded shape of src/changes/git.ts: the class and its constructor
  // both end on the line before the next non-member.
  const extents = changedSymbolExtents([
    sym("execFileAsync", "constant", 7), sym("GIT_TIMEOUT_MS", "constant", 9),
    sym("GitError", "class", 11), sym("constructor", "method", 12),
    sym("git", "function", 21), sym("gitBuffer", "function", 41),
  ], 100);
  assert.deepEqual(extents.map((extent) => [extent.name, extent.startLine, extent.endLine]), [
    ["execFileAsync", 7, 8], ["GIT_TIMEOUT_MS", 9, 10],
    ["GitError", 11, 20], ["constructor", 12, 20],
    ["git", 21, 40], ["gitBuffer", 41, 100],
  ]);
});

test("extents: every container kind skips property/method/variable members and stops at the next symbol of any other kind", () => {
  for (const kind of ["class", "interface", "struct", "enum", "type_alias", "trait", "record", "component"]) {
    const extents = changedSymbolExtents([
      sym("Box", kind, 1), sym("field", "property", 2), sym("run", "method", 3), sym("local", "variable", 4), sym("after", "constant", 5),
    ], 9);
    assert.deepEqual(extents.map((extent) => [extent.name, extent.startLine, extent.endLine]), [
      ["Box", 1, 4], ["field", 2, 2], ["run", 3, 3], ["local", 4, 4], ["after", 5, 9],
    ], kind);
  }
  // A container that is last, or followed only by members, runs to lastLine.
  assert.deepEqual(
    changedSymbolExtents([sym("Box", "class", 1), sym("field", "property", 2)], 30).map((extent) => [extent.name, extent.endLine]),
    [["Box", 30], ["field", 30]],
  );
});

test("extents: symbols starting before line 1 are skipped; same-line symbols keep a non-empty extent; an unsorted listing reads in source order", () => {
  assert.deepEqual(changedSymbolExtents([sym("bad", "function", 0), sym("worse", "function", -4), sym("ok", "function", 5)], 9), [
    { name: "ok", kind: "function", startLine: 5, endLine: 9 },
  ]);
  // Two symbols on one line: both must be able to meet a hunk on that line.
  assert.deepEqual(
    changedSymbolExtents([sym("a", "constant", 5), sym("b", "constant", 5), sym("c", "function", 8)], 12).map((extent) => [extent.name, extent.startLine, extent.endLine]),
    [["a", 5, 5], ["b", 5, 7], ["c", 8, 12]],
  );
  // A symbol past the last changed line gets a one-line extent, which no hunk can meet.
  assert.deepEqual(changedSymbolExtents([sym("late", "function", 40)], 12), [{ name: "late", kind: "function", startLine: 40, endLine: 40 }]);
  assert.deepEqual(
    changedSymbolExtents([sym("second", "function", 20), sym("first", "function", 10)], 30).map((extent) => [extent.name, extent.startLine, extent.endLine]),
    [["first", 10, 19], ["second", 20, 30]],
  );
});

// ---------------------------------------------------------------------------
// Hunk selection and dropped kinds
// ---------------------------------------------------------------------------

test("hunk selection: a symbol is selected by the hunks whose new-side region meets its extent, ascending; a deletion-only hunk selects nothing", async () => {
  const codeMap = fakeCodeMap({ maps: { "src/a.ts": [
    sym("a", "function", 10), sym("b", "function", 20), sym("c", "function", 30), sym("d", "function", 50),
  ] } });
  // Hunks: [12,14] meets a; [19,20] meets a and b; [50,50] has no new-side line; [44,45] meets c.
  const structure = await buildChangeStructure(changeSet(file("src/a.ts", hunk(12, 3), hunk(19, 2), hunk(50, 0), hunk(44, 2))), codeMap);
  assert.equal(structure.truncated, false);
  assert.deepEqual(structure.context.files[0].symbols, [
    { name: "a", kind: "function", startLine: 10, endLine: 19, hunkIndexes: [0, 1] },
    { name: "b", kind: "function", startLine: 20, endLine: 29, hunkIndexes: [1] },
    { name: "c", kind: "function", startLine: 30, endLine: 49, hunkIndexes: [3] },
  ]);
  // `d` (line 50) is not selected: its extent is the one line it starts on, and the deletion-only hunk there has no new-side region.
  assert.deepEqual(structure.stats, { files: 1, indexedFiles: 1, symbols: 3, sites: 0, changedSites: 0 });
});

test("hunk selection: a file whose hunks meet no symbol is indexed with no changed symbol; a deletion-only change selects nothing", async () => {
  const codeMap = fakeCodeMap({ maps: { "src/a.ts": [sym("a", "function", 10), sym("b", "function", 100)] } });
  // A change above the first symbol (a leading comment, say) belongs to no extent.
  const structure = await buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 5))), codeMap);
  assert.deepEqual(names(structure), [["src/a.ts", []]]);
  assert.equal(structure.truncated, false);
  const removal = await buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 0))), codeMap);
  assert.deepEqual(names(removal), [["src/a.ts", []]]);
  assert.deepEqual(codeMap.calls.callers, [], "no changed symbol, no relation call");
});

test("dropped kinds: import, export and route carry no contract and are never changed symbols", async () => {
  const codeMap = fakeCodeMap({ maps: { "src/app.ts": [
    sym("react", "import", 1), sym("handler", "function", 4), sym("main", "export", 8), sym("/health", "route", 12),
  ] } });
  const structure = await buildChangeStructure(changeSet(file("src/app.ts", hunk(1, 20))), codeMap);
  assert.deepEqual(names(structure), [["src/app.ts", ["handler"]]]);
});

test("members: a property or variable under a container is dropped when the container meets the same hunks; kept when it meets a hunk alone; methods are always kept", async () => {
  const symbols = [sym("Config", "class", 1), sym("limit", "property", 2), sym("load", "method", 3), sym("flag", "variable", 4), sym("after", "constant", 6)];

  // Only the property's line changed: the class already represents that change.
  const underContainer = await buildChangeStructure(changeSet(file("src/config.ts", hunk(2, 1))), fakeCodeMap({ maps: { "src/config.ts": symbols } }));
  assert.deepEqual(names(underContainer), [["src/config.ts", ["Config"]]]);

  // The method's line changed too: a method is kept even though the class meets its hunk as well.
  const method = await buildChangeStructure(changeSet(file("src/config.ts", hunk(2, 1), hunk(3, 1))), fakeCodeMap({ maps: { "src/config.ts": symbols } }));
  assert.deepEqual(method.context.files[0].symbols.map((symbol) => [symbol.name, symbol.hunkIndexes]), [["Config", [0, 1]], ["load", [1]]]);

  // A member the container does not cover: `narrow` ends the class before `tail`,
  // so a hunk on `tail` is met by the property alone.
  const split = [sym("Narrow", "class", 1), sym("head", "property", 2), sym("static", "constant", 3), sym("tail", "variable", 4)];
  const alone = await buildChangeStructure(changeSet(file("src/config.ts", hunk(4, 1))), fakeCodeMap({ maps: { "src/config.ts": split } }));
  assert.deepEqual(names(alone), [["src/config.ts", ["tail"]]]);
  // …while a hunk on `head` is the class's change.
  const covered = await buildChangeStructure(changeSet(file("src/config.ts", hunk(2, 1))), fakeCodeMap({ maps: { "src/config.ts": split } }));
  assert.deepEqual(names(covered), [["src/config.ts", ["Narrow"]]]);

  // A top-level object property has no container above it.
  const topLevel = await buildChangeStructure(
    changeSet(file("src/config.ts", hunk(2, 1))),
    fakeCodeMap({ maps: { "src/config.ts": [sym("cfg", "constant", 1), sym("limit", "property", 2)] } }),
  );
  assert.deepEqual(names(topLevel), [["src/config.ts", ["limit"]]]);
});

// ---------------------------------------------------------------------------
// Ranking and caps
// ---------------------------------------------------------------------------

test("ranking: definitions first, then the symbols meeting more hunks, then source order", async () => {
  const codeMap = fakeCodeMap({ maps: { "src/a.ts": [
    sym("helper", "constant", 1), sym("alpha", "function", 10), sym("beta", "function", 30), sym("gamma", "constant", 50), sym("delta", "method", 70),
  ] } });
  // hunks 0,1,2,3,4 meet helper, alpha, alpha, gamma, delta respectively.
  const structure = await buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 1), hunk(11, 1), hunk(12, 1), hunk(51, 1), hunk(71, 1))), codeMap);
  assert.deepEqual(names(structure), [["src/a.ts", ["alpha", "delta", "helper", "gamma"]]]);
  assert.deepEqual(structure.context.files[0].symbols.map((symbol) => symbol.hunkIndexes), [[1, 2], [4], [0], [3]]);
});

test("caps: maxSymbolsPerFile and maxSymbols cut in rank and file order and set truncated", async () => {
  const maps = {
    "src/a.ts": [sym("a1", "function", 1), sym("a2", "function", 3), sym("a3", "function", 5)],
    "src/b.ts": [sym("b1", "function", 1), sym("b2", "function", 3), sym("b3", "function", 5)],
  };
  const set = changeSet(file("src/a.ts", hunk(1, 6)), file("src/b.ts", hunk(1, 6)));
  const full = await buildChangeStructure(set, fakeCodeMap({ maps }));
  assert.equal(full.truncated, false);
  assert.deepEqual(names(full), [["src/a.ts", ["a1", "a2", "a3"]], ["src/b.ts", ["b1", "b2", "b3"]]]);

  const perFile = await buildChangeStructure(set, fakeCodeMap({ maps }), { maxSymbolsPerFile: 2 });
  assert.equal(perFile.truncated, true);
  assert.equal(perFile.context.truncated, true);
  assert.deepEqual(names(perFile), [["src/a.ts", ["a1", "a2"]], ["src/b.ts", ["b1", "b2"]]]);

  // The overall budget is spent in file order: the first file is served first.
  const overall = await buildChangeStructure(set, fakeCodeMap({ maps }), { maxSymbols: 4 });
  assert.equal(overall.truncated, true);
  assert.deepEqual(names(overall), [["src/a.ts", ["a1", "a2", "a3"]], ["src/b.ts", ["b1"]]]);
  assert.deepEqual(overall.stats, { files: 2, indexedFiles: 2, symbols: 4, sites: 0, changedSites: 0 });
  // A file left without symbols by the budget is still indexed: it has an entry with none.
  const starved = await buildChangeStructure(set, fakeCodeMap({ maps }), { maxSymbols: 3 });
  assert.deepEqual(names(starved), [["src/a.ts", ["a1", "a2", "a3"]], ["src/b.ts", []]]);
});

test("files: excluded, deleted and hunk-less files are never asked for; maxFiles cuts in change-set order and sets truncated", async () => {
  const maps = { "src/a.ts": [sym("a", "function", 1)], "src/b.ts": [sym("b", "function", 1)], "src/c.ts": [sym("c", "function", 1)], "docs/readme.md": [] };
  const set = changeSet(
    file("docs/readme.md", hunk(1, 1)),
    { ...file("src/gone.ts", hunk(0, 0)), status: "deleted" },
    { ...file(".env", hunk(1, 1)), excluded: true, excludedReason: "secret path" },
    file("src/renamed.ts"),
    file("src/a.ts", hunk(1, 3)),
    file("src/b.ts", hunk(1, 3)),
    file("src/c.ts", hunk(1, 3)),
  );
  const codeMap = fakeCodeMap({ maps });
  const structure = await buildChangeStructure(set, codeMap);
  assert.deepEqual(codeMap.calls.fileSymbols, ["docs/readme.md", "src/a.ts", "src/b.ts", "src/c.ts"], "change-set order, without the excluded, deleted and hunk-less files");
  assert.deepEqual(names(structure), [["docs/readme.md", []], ["src/a.ts", ["a"]], ["src/b.ts", ["b"]], ["src/c.ts", ["c"]]]);
  assert.deepEqual(structure.stats, { files: 4, indexedFiles: 4, symbols: 3, sites: 0, changedSites: 0 });
  assert.equal(structure.truncated, false);

  const cutCodeMap = fakeCodeMap({ maps });
  const cut = await buildChangeStructure(set, cutCodeMap, { maxFiles: 2 });
  assert.deepEqual(cutCodeMap.calls.fileSymbols, ["docs/readme.md", "src/a.ts"]);
  assert.deepEqual(names(cut), [["docs/readme.md", []], ["src/a.ts", ["a"]]]);
  assert.equal(cut.truncated, true);
  // `files` counts what the map considered; the progress line reports the ratio of those.
  assert.equal(cut.stats.files, 2);
  assert.equal(cut.stats.indexedFiles, 2);
});

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

test("relations: one callers call per changed symbol, pinned with its file and the caller limit", async () => {
  const codeMap = fakeCodeMap({ maps: { "src/a.ts": [sym("git", "function", 21), sym("constructor", "method", 12), sym("skip", "import", 1)] } });
  const structure = await buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 40))), codeMap, { maxCallersPerSymbol: 7 });
  // Definition kinds rank first; the dropped kind never gets a call.
  assert.deepEqual(codeMap.calls.callers, [
    { symbol: "constructor", opts: { file: "src/a.ts", limit: 7 } },
    { symbol: "git", opts: { file: "src/a.ts", limit: 7 } },
  ]);
  assert.equal(DEFAULT_CHANGE_STRUCTURE_OPTIONS.maxCallersPerSymbol, 10);
  assert.deepEqual(structure.context.files[0].sites, []);
});

test("sites: one per symbol|path|line, changed sites first then by path and line, the changed flag set, the per-file cap applied after ordering", async () => {
  const codeMap = fakeCodeMap({
    maps: { "src/a.ts": [sym("a", "function", 1), sym("b", "function", 11)] },
    relations: {
      "a@src/a.ts": [
        row("x", "src/other.ts", 100, 5),
        row("y", "src/a.ts", 3, 9),
        row("x", "src/other.ts", 100, 5),
        row("noFile", "", 7, 3),
        row("w", "src/other.ts", 100, 2),
        row("pre171", "src/old.ts", 44),
        row("peer", "src/b.ts", 8, 31),
      ],
      "b@src/a.ts": [row("q", "src/other.ts", 100, 5)],
    },
  });
  const set = changeSet(file("src/a.ts", hunk(1, 20)), file("src/b.ts", hunk(1, 5)));
  const structure = await buildChangeStructure(set, codeMap);
  const [a] = structure.context.files;
  // src/b.ts is a changed file of this change set but is not indexed: no entry, and it still marks its sites as changed.
  assert.equal(structure.context.files.length, 1);
  assert.deepEqual(a.sites, [
    { symbol: "a", name: "y", path: "src/a.ts", line: 9, changed: true },
    { symbol: "a", name: "peer", path: "src/b.ts", line: 31, changed: true },
    { symbol: "a", name: "pre171", path: "src/old.ts", line: 44, changed: false },
    { symbol: "a", name: "w", path: "src/other.ts", line: 2, changed: false },
    { symbol: "a", name: "x", path: "src/other.ts", line: 5, changed: false },
    { symbol: "b", name: "q", path: "src/other.ts", line: 5, changed: false },
  ]);
  assert.deepEqual(structure.stats, { files: 2, indexedFiles: 1, symbols: 2, sites: 6, changedSites: 2 });
  assert.equal(structure.truncated, false);

  // The cap keeps the head of the ordered list, so changed sites survive first.
  const capped = await buildChangeStructure(set, fakeCodeMap({
    maps: { "src/a.ts": [sym("a", "function", 1), sym("b", "function", 11)] },
    relations: { "a@src/a.ts": [row("x", "src/other.ts", 100, 5), row("peer", "src/b.ts", 8, 31), row("w", "src/other.ts", 100, 2), row("y", "src/a.ts", 3, 9)] },
  }), { maxSitesPerFile: 3 });
  assert.deepEqual(capped.context.files[0].sites.map((site) => `${site.name}@${site.path}:${site.line}`), ["y@src/a.ts:9", "peer@src/b.ts:31", "w@src/other.ts:2"]);
  assert.equal(capped.truncated, true);
});

test("maxRelationCalls: the first symbols in file order get their call; the rest are left without sites and the map is truncated", async () => {
  const codeMap = fakeCodeMap({ maps: {
    "src/a.ts": [sym("a1", "function", 1), sym("a2", "function", 3), sym("a3", "function", 5)],
    "src/b.ts": [sym("b1", "function", 1)],
  } });
  const structure = await buildChangeStructure(
    changeSet(file("src/a.ts", hunk(1, 6)), file("src/b.ts", hunk(1, 3))), codeMap, { maxRelationCalls: 3, concurrency: 2 },
  );
  assert.deepEqual(codeMap.calls.callers.map((call) => call.symbol).sort(), ["a1", "a2", "a3"]);
  assert.equal(structure.truncated, true);
});

test("a throwing callers for one symbol skips that symbol; the others keep their sites", async () => {
  const codeMap = fakeCodeMap({
    maps: { "src/a.ts": [sym("a1", "function", 1), sym("a2", "function", 3), sym("a3", "function", 5)] },
    callers: (symbol) => {
      if (symbol === "a2") return Promise.reject(new Error("codegraph callers exited 1: boom"));
      return Promise.resolve([row(`${symbol}-caller`, "src/other.ts", 10, 20)]);
    },
  });
  const structure = await buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 6))), codeMap);
  assert.deepEqual(structure.context.files[0].sites.map((site) => site.symbol), ["a1", "a3"]);
  assert.equal(structure.truncated, false, "a provider failure is not a cut");
});

test("malformed provider answers degrade like failed ones: a non-list, a null row or an unreadable row skips its symbol or file", async () => {
  const set = changeSet(file("src/a.ts", hunk(1, 6)));
  // A non-list answer, a null row and a row with no call line: no site from the first two, a start-line site from the third.
  const odd = fakeCodeMap({
    maps: { "src/a.ts": [sym("a1", "function", 1), sym("a2", "function", 3), sym("a3", "function", 5)] },
    callers: (symbol) => {
      if (symbol === "a1") return Promise.resolve({ not: "a list" });
      if (symbol === "a2") return Promise.resolve([null, row("late", "src/old.ts", 44)]);
      return Promise.resolve([undefined]);
    },
  });
  const structure = await buildChangeStructure(set, odd);
  assert.deepEqual(structure.context.files[0].sites, [{ symbol: "a2", name: "late", path: "src/old.ts", line: 44, changed: false }]);
  assert.equal(structure.truncated, false);

  // A symbol row that cannot be read skips its file — not the build.
  const unreadable = fakeCodeMap({ maps: {} });
  unreadable.fileSymbols = async (path) => ({
    path, indexed: true, usedBy: [],
    symbols: [{ get startLine() { throw new Error("malformed index row"); }, name: "a", kind: "function" }],
  });
  assert.equal(await buildChangeStructure(set, unreadable), null, "the only changed file is left out, so there is no map");
  const partial = await buildChangeStructure(
    changeSet(file("src/a.ts", hunk(1, 6)), file("src/b.ts", hunk(1, 6))),
    { ...fakeCodeMap({ maps: { "src/b.ts": [sym("b", "function", 1)] } }), fileSymbols: async (path) => (path === "src/a.ts"
      ? { path, indexed: true, symbols: [{ get startLine() { throw new Error("malformed index row"); } }], usedBy: [] }
      : { path, indexed: true, symbols: [sym("b", "function", 1)], usedBy: [] }) },
  );
  assert.deepEqual(names(partial), [["src/b.ts", ["b"]]]);
});

test("fileSymbols: a throwing lookup skips that file; a provider without the method treats every file as not indexed", async () => {
  const maps = { "src/a.ts": [sym("a", "function", 1)], "src/b.ts": [sym("b", "function", 1)] };
  const set = changeSet(file("src/a.ts", hunk(1, 3)), file("src/b.ts", hunk(1, 3)));
  const throwing = fakeCodeMap({ maps, fileSymbols: (path) => (path === "src/b.ts" ? Promise.reject(new Error("codegraph node: bad_output")) : undefined) });
  const structure = await buildChangeStructure(set, throwing);
  assert.deepEqual(names(structure), [["src/a.ts", ["a"]]]);
  assert.deepEqual(structure.stats, { files: 2, indexedFiles: 1, symbols: 1, sites: 0, changedSites: 0 });

  const missing = fakeCodeMap({ maps });
  delete missing.fileSymbols;
  assert.equal(await buildChangeStructure(set, missing), null);
  assert.deepEqual(missing.calls.callers, []);
});

test("degraded: a provider without structural queries gets null and no provider call", async () => {
  const codeMap = fakeCodeMap({ maps: { "src/a.ts": [sym("a", "function", 1)] } });
  codeMap.structuralQueries = false;
  assert.equal(await buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 3))), codeMap), null);
  assert.deepEqual(codeMap.calls, { fileSymbols: [], callers: [] });
});

test("nothing indexed: docs/config-only changes and empty change sets yield null", async () => {
  const set = changeSet(file("README.md", hunk(1, 3)), file("package.json", hunk(1, 3)));
  assert.equal(await buildChangeStructure(set, fakeCodeMap({ maps: {} })), null);
  assert.equal(await buildChangeStructure(changeSet(), fakeCodeMap()), null);
  // A change with nothing eligible (only a deleted file) asks the provider nothing.
  const codeMap = fakeCodeMap();
  assert.equal(await buildChangeStructure(changeSet({ ...file("gone.ts", hunk(0, 0)), status: "deleted" }), codeMap), null);
  assert.deepEqual(codeMap.calls, { fileSymbols: [], callers: [] });
});

test("deterministic: the same input yields a deep-equal map whatever order the provider answers in", async () => {
  const maps = {
    "src/a.ts": [sym("a1", "function", 1), sym("a2", "function", 3), sym("a3", "function", 5)],
    "src/b.ts": [sym("b1", "function", 1), sym("b2", "function", 3)],
  };
  const relations = {
    "a1@src/a.ts": [row("x", "src/b.ts", 2, 4), row("y", "src/c.ts", 9, 9)],
    "a3@src/a.ts": [row("x", "src/b.ts", 2, 1)],
    "b1@src/b.ts": [row("a2", "src/a.ts", 4, 6), row("z", "src/d.ts", 1, 1)],
    "b2@src/b.ts": [row("q", "src/e.ts", 1, 7)],
  };
  // Every call settles after a delay picked from `delays` by its arrival order, so two runs interleave differently.
  const build = async (delays) => {
    let arrived = 0;
    const settle = (value) => new Promise((resolve, reject) => {
      const delay = delays[arrived++ % delays.length];
      setTimeout(() => resolve(value), delay);
      // What the pool must drop: a late rejection after the value, or after the deadline.
      setTimeout(() => reject(new Error("late rejection")), delay + 5);
    });
    const codeMap = fakeCodeMap({
      maps,
      relations,
      fileSymbols: (path) => settle({ path, indexed: true, symbols: maps[path], usedBy: [] }),
      callers: (symbol, opts) => settle(relations[`${symbol}@${opts.file}`] ?? []),
    });
    return buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 6)), file("src/b.ts", hunk(1, 6))), codeMap);
  };
  const first = await build([1, 9, 4, 6]);
  const second = await build([7, 2, 11, 3]);
  assert.deepEqual(first, second);
  assert.equal(first.truncated, false);
  assert.deepEqual(first.context.files.map((entry) => [entry.path, entry.sites.map((site) => `${site.symbol}<-${site.path}:${site.line}`)]), [
    ["src/a.ts", ["a3<-src/b.ts:1", "a1<-src/b.ts:4", "a1<-src/c.ts:9"]],
    ["src/b.ts", ["b1<-src/a.ts:6", "b1<-src/d.ts:1", "b2<-src/e.ts:7"]],
  ]);
});

test("concurrency: at most `concurrency` provider calls are in flight, the default being 4", async () => {
  const run = async (options) => {
    let active = 0;
    let peak = 0;
    const codeMap = fakeCodeMap({
      maps: { "src/a.ts": Array.from({ length: 12 }, (_, i) => sym(`f${i}`, "function", 1 + 2 * i)) },
      callers: () => new Promise((resolve) => {
        active += 1; peak = Math.max(peak, active);
        setTimeout(() => { active -= 1; resolve([]); }, 5);
      }),
    });
    const structure = await buildChangeStructure(changeSet(file("src/a.ts", hunk(1, 30))), codeMap, { maxSymbolsPerFile: 12, ...options });
    assert.equal(codeMap.calls.callers.length, 12);
    assert.equal(structure.stats.symbols, 12);
    return peak;
  };
  assert.equal(DEFAULT_CHANGE_STRUCTURE_OPTIONS.concurrency, 4);
  assert.ok((await run({})) <= 4, "default cap");
  assert.ok((await run({ concurrency: 2 })) <= 2, "explicit cap");
  assert.equal(await run({ concurrency: 0 }), 1, "an unusable cap degrades to serial");
});

test("time budget: no relation call starts once the budget has passed, and a hanging call cannot hold the map", async () => {
  const symbols = { "src/a.ts": Array.from({ length: 8 }, (_, i) => sym(`f${i}`, "function", 1 + 2 * i)) };
  const set = changeSet(file("src/a.ts", hunk(1, 20)));
  const slow = fakeCodeMap({
    maps: symbols,
    callers: () => new Promise((resolve) => setTimeout(() => resolve([]), 15)),
  });
  const structure = await buildChangeStructure(set, slow, { timeBudgetMs: 30, concurrency: 1, maxSymbolsPerFile: 8 });
  assert.ok(slow.calls.callers.length >= 1 && slow.calls.callers.length < 8, `expected the budget to stop the calls (made ${slow.calls.callers.length})`);
  assert.equal(structure.truncated, true);
  assert.equal(structure.stats.symbols, 8, "the symbols were listed before the budget ran out");

  const hanging = fakeCodeMap({ maps: symbols, callers: () => new Promise(() => {}) });
  const started = Date.now();
  const stalled = await buildChangeStructure(set, hanging, { timeBudgetMs: 20, concurrency: 4, maxSymbolsPerFile: 8 });
  assert.ok(Date.now() - started < 5000, "a hanging provider call does not hold the build");
  // Exactly one wave: a worker whose call outlived the budget stops there. Re-reading the wall clock instead let the timer's clock and Date.now() disagree by under a millisecond under load, and a fifth call was admitted (seen in a loaded full-suite run).
  assert.ok(hanging.calls.callers.length <= 4);
  assert.equal(stalled.truncated, true);
  assert.deepEqual(stalled.context.files[0].sites, []);
});
