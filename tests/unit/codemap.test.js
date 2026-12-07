import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCodeMap } from "../../dist/codemap/provider.js";
import { CodeGraphCliAdapter, CodeMapError, codegraphInit, codegraphSync, parseFileSymbols } from "../../dist/codemap/codegraph-cli.js";

// Option specs mirroring `codegraph --help` for 1.6.4, the version the image
// installs (Dockerfile pins @colbymchenry/codegraph@1.6.4). The fake CLI below
// rejects any option a real commander-built CLI would reject, so a flag the
// adapter is not allowed to use fails here exactly like in production
// (`error: unknown option '-p'`, exit 1) instead of being silently accepted.
//
// value: options that consume the next argument; bool: flag-only options;
// positional: `"<name>?"` optional single, `"<name>!"` required single,
// `"<name>*"` optional variadic, null = no positional args. Arity is enforced
// with the real commander wordings (`missing required argument`, `too many
// arguments`), mirroring the usage lines: status/sync/init/uninit take an
// optional [path], query/callers/callees/impact take a required <search>/
// <symbol>, node an optional [name], affected takes variadic [files...],
// files takes none.
const CLI_SPEC = {
  init: { value: [], bool: ["-y", "--yes", "--force", "--incremental", "--language", "--exclude", "--no-gitignore"], positional: "path?" },
  uninit: { value: [], bool: ["--yes"], positional: "path?" },
  sync: { value: [], bool: ["-q", "--quiet"], positional: "path?" },
  status: { value: [], bool: ["-j", "--json"], positional: "path?" },
  query: { value: ["-p", "--path", "-l", "--limit", "-k", "--kind"], bool: ["-j", "--json"], positional: "search!" },
  callers: { value: ["-p", "--path", "-l", "--limit", "-f", "--file"], bool: ["-j", "--json"], positional: "symbol!" },
  callees: { value: ["-p", "--path", "-l", "--limit", "-f", "--file"], bool: ["-j", "--json"], positional: "symbol!" },
  impact: { value: ["-p", "--path", "-d", "--depth", "-f", "--file"], bool: ["-j", "--json"], positional: "symbol!" },
  node: { value: ["-p", "--path", "-f", "--file", "--offset", "--limit"], bool: ["--symbols-only"], positional: "name?" },
  affected: { value: ["-p", "--path", "-d", "--depth", "-f", "--filter"], bool: ["--stdin", "-j", "--json", "-q", "--quiet"], positional: "files*" },
  files: { value: ["-p", "--path", "--filter", "--pattern", "--format", "--max-depth"], bool: ["-j", "--json", "--no-metadata"], positional: null },
};

// handler per subcommand: { json: value } prints JSON, { stdout: text } prints
// raw text, { exit: n, stderr: text } fails like the real CLI would. Any
// handler may add `argvLog: "<file>"`: the fake then records the exact argv
// it accepted there, so a test can assert what the adapter passed.
function makeFakeCodegraph(handlers) {
  const binDir = mkdtempSync(path.join(tmpdir(), "pir-fakebin-"));
  const script = path.join(binDir, "codegraph");
  const body = `#!/usr/bin/env node
const spec = ${JSON.stringify(CLI_SPEC)};
const handlers = ${JSON.stringify(handlers)};
const [sub, ...rest] = process.argv.slice(2);
const handler = handlers[sub];
if (!handler) { process.stderr.write("unknown command '" + sub + "'\\n"); process.exit(1); }
const s = spec[sub] || { value: [], bool: [], positional: null };
const positionals = [];
let readStdin = false;
for (let i = 0; i < rest.length; i++) {
  const tok = rest[i];
  if (tok === "--") { positionals.push(...rest.slice(i + 1)); break; }
  if (tok.startsWith("-") && tok !== "-") {
    if (s.bool.includes(tok)) { if (tok === "--stdin") readStdin = true; continue; }
    if (s.value.includes(tok)) { i++; continue; }
    process.stderr.write("error: unknown option '" + tok + "'\\n");
    process.exit(1);
  }
  positionals.push(tok);
}
// Positional arity, with commander 1.6.0's exact wordings (verified against
// the real binary): a required arg may not be missing, and no subcommand
// accepts more positionals than its usage line declares.
const p = typeof s.positional === "string" ? s.positional : null;
const max = p === null ? 0 : p.endsWith("*") ? Infinity : 1;
if (p !== null && p.endsWith("!") && positionals.length < 1) {
  process.stderr.write("error: missing required argument '" + p.slice(0, -1) + "'\\n");
  process.exit(1);
}
if (positionals.length > max) {
  process.stderr.write("error: too many arguments for '" + sub + "'. Expected " + max + (max === 1 ? " argument" : " arguments") + " but got " + positionals.length + ".\\n");
  process.exit(1);
}
if (readStdin) { try { require("node:fs").readFileSync(0, "utf8"); } catch {} }
if (handler.argvLog) require("node:fs").writeFileSync(handler.argvLog, JSON.stringify({ sub, rest }));
if (handler.exit !== undefined) {
  if (handler.stderr) process.stderr.write(handler.stderr);
  process.exit(handler.exit);
}
if (handler.stdout !== undefined) { process.stdout.write(handler.stdout); process.exit(0); }
if (handler.json !== undefined) { console.log(JSON.stringify(handler.json)); process.exit(0); }
`;
  writeFileSync(script, body);
  chmodSync(script, 0o755);
  return { binDir, script };
}

async function withPath(binDir, fn) {
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = oldPath;
  }
}

test("CodeGraphCliAdapter maps query/callers/impact/affected/files payloads", async () => {
  const { binDir } = makeFakeCodegraph({
    status: { json: { initialized: true, version: "1.6.0", fileCount: 10, nodeCount: 100, edgeCount: 200, lastIndexed: "2026-01-01", pendingChanges: 2 } },
    query: {
      json: [
        { node: { kind: "function", name: "retry", qualifiedName: "PaymentService.retry", filePath: "src/pay.ts", startLine: 10, endLine: 40, signature: "retry()" }, score: 0.9 },
      ],
    },
    callers: { json: { symbol: "PaymentService.retry", callers: [{ name: "PaymentController.post", kind: "method", filePath: "src/api.ts", startLine: 5 }] } },
    callees: { json: { symbol: "PaymentService.retry", callees: [{ name: "PaymentGateway.charge", kind: "method", filePath: "src/gw.ts", startLine: 9 }] } },
    impact: { json: { symbol: "PaymentService.retry", depth: 2, nodeCount: 3, edgeCount: 4, affected: [{ name: "Reconciliation.run", kind: "function", filePath: "src/recon.ts", startLine: 1 }] } },
    affected: { json: { changedFiles: ["src/pay.ts"], affectedTests: ["test/pay.test.ts"], totalDependentsTraversed: 5 } },
    files: { json: [{ path: "src/pay.ts", language: "typescript", nodeCount: 12, size: 400 }] },
    // Real quiet sync prints nothing; ensureSynced must judge by exit code only.
    sync: { stdout: "" },
  });
  await withPath(binDir, async () => {
    const adapter = new CodeGraphCliAdapter("/tmp/repo");
    const status = await adapter.status();
    assert.equal(status.initialized, true);
    assert.equal(status.pendingChanges, 2);

    const symbols = await adapter.searchSymbols("retry");
    assert.equal(symbols[0].qualifiedName, "PaymentService.retry");

    const callers = await adapter.callers("PaymentService.retry");
    assert.equal(callers[0].name, "PaymentController.post");

    const dependents = await adapter.dependents("PaymentService.retry");
    assert.equal(dependents[0].name, "Reconciliation.run");

    const affected = await adapter.affectedTests(["src/pay.ts"]);
    assert.deepEqual(affected.affectedTests, ["test/pay.test.ts"]);

    const files = await adapter.fileOverview();
    assert.equal(files[0].path, "src/pay.ts");

    const synced = await adapter.ensureSynced();
    assert.equal(synced.pendingChanges, 2); // fake sync doesn't change status payload
  });
});

test("createCodeMap activates codegraph when the index is initialized", async () => {
  // Regression guard for flags the real CLI does not accept: the fake rejects
  // them like commander would, so this fails if any adapter invocation drifts
  // from codegraph 1.6.0's signatures (e.g. `status -j -p <path>`).
  const { binDir } = makeFakeCodegraph({
    status: { json: { initialized: true, version: "1.6.0", pendingChanges: 0 } },
  });
  await withPath(binDir, async () => {
    const result = await createCodeMap("/tmp/repo");
    assert.equal(result.degraded, false);
    assert.equal(result.provider.kind, "codegraph");
    assert.equal(result.provider.structuralQueries, true);
  });
});

test("codegraphInit/codegraphSync speak the 1.6.0 flag surface (regression guard)", async () => {
  // The fake CLI rejects options commander would reject, so `init -y <path>`
  // and `sync -q <path>` only pass while they match the real signatures.
  const { binDir } = makeFakeCodegraph({
    init: { stdout: "" },
    sync: { stdout: "" },
  });
  await withPath(binDir, async () => {
    await codegraphInit("/tmp/repo");
    await codegraphSync("/tmp/repo");
  });
});

test("codegraphInit surfaces non-zero exits as failed, not silently", async () => {
  const { binDir } = makeFakeCodegraph({ init: { exit: 1, stderr: "error: nope" } });
  await withPath(binDir, async () => {
    await assert.rejects(
      codegraphInit("/tmp/repo"),
      (err) => err instanceof CodeMapError && err.kind === "failed",
    );
  });
});

test("createCodeMap degrades when codegraph is not installed", async () => {  const emptyBin = mkdtempSync(path.join(tmpdir(), "pir-emptybin-"));
  const oldPath = process.env.PATH;
  process.env.PATH = emptyBin; // no codegraph anywhere
  try {
    const repo = mkdtempSync(path.join(tmpdir(), "pir-repo-"));
    writeFileSync(path.join(repo, "a.ts"), "export const a = 1;");
    const result = await createCodeMap(repo);
    assert.equal(result.degraded, true);
    assert.equal(result.provider.structuralQueries, false);
    const files = await result.provider.fileOverview();
    assert.equal(files.length, 1);
    await assert.rejects(() => result.provider.searchSymbols("a"));
  } finally {
    process.env.PATH = oldPath;
  }
});

test("createCodeMap degrades when index not initialized", async () => {
  const { binDir } = makeFakeCodegraph({
    status: { json: { initialized: false } },
  });
  await withPath(binDir, async () => {
    const result = await createCodeMap("/tmp/anything");
    assert.equal(result.degraded, true);
    assert.equal(result.reason, "not_initialized");
    assert.ok(result.detail);
  });
});

test("createCodeMap classifies probe crashes as probe_failed, not not_initialized", async () => {
  const { binDir } = makeFakeCodegraph({
    status: { exit: 1, stderr: "error: unknown option '-p'\n" },
  });
  await withPath(binDir, async () => {
    const result = await createCodeMap("/tmp/anything");
    assert.equal(result.degraded, true);
    assert.equal(result.reason, "probe_failed");
    assert.match(result.detail, /probe failed/);
  });
});

test("runJson recognizes the real 1.6.0 not-initialized wording", async () => {
  // 1.6.0 prints: CodeGraph not initialized in <path> / Run "codegraph init"...
  const { binDir } = makeFakeCodegraph({
    status: { json: { initialized: true, pendingChanges: 0 } },
    query: { exit: 1, stderr: 'Run "codegraph init" to initialize\n' },
  });
  await withPath(binDir, async () => {
    const adapter = new CodeGraphCliAdapter("/tmp/repo");
    await assert.rejects(
      () => adapter.searchSymbols("x"),
      (err) => err.kind === "not_initialized",
    );
  });
});

test("hard failures mentioning codegraph init stay classified as failed", async () => {
  // e.g. an index-corruption hint suggesting an unquoted `codegraph init
  // --force` rebuild: a plain re-init will not fix it, so it must not be
  // sniffed into the clean not_initialized degradation.
  const { binDir } = makeFakeCodegraph({
    status: { json: { initialized: true, pendingChanges: 0 } },
    query: { exit: 1, stderr: "index corrupt: run codegraph init --force to rebuild\n" },
  });
  await withPath(binDir, async () => {
    const adapter = new CodeGraphCliAdapter("/tmp/repo");
    await assert.rejects(
      () => adapter.searchSymbols("x"),
      (err) => err.kind === "failed" && /index corrupt/.test(err.message),
    );
  });
});

test("the 1.6.0 'no .codegraph/ index exists' wording classifies as not_initialized", async () => {
  const { binDir } = makeFakeCodegraph({
    status: { json: { initialized: true, pendingChanges: 0 } },
    query: {
      exit: 1,
      stderr: "CodeGraph isn't available here — no .codegraph/ index exists in /tmp/repo. (The project owner can enable CodeGraph with 'codegraph init'.)\n",
    },
  });
  await withPath(binDir, async () => {
    const adapter = new CodeGraphCliAdapter("/tmp/repo");
    await assert.rejects(
      () => adapter.searchSymbols("x"),
      (err) => err.kind === "not_initialized",
    );
  });
});

test("the fake CLI enforces positional arity like commander (regression guard for the guard)", async () => {
  // The fake positions itself as the argv-fidelity regression guard (a wrong
  // flag or arity shape must fail here exactly like the real CLI). Directly
  // exec the generated binary: a required symbol may not be missing, and no
  // subcommand may take more positionals than its usage line declares.
  const { execFileSync } = await import("node:child_process");
  const { script } = makeFakeCodegraph({
    status: { json: { initialized: true, pendingChanges: 0 } },
    callers: { json: { symbol: "x", callers: [] } },
    files: { json: [] },
  });
  const run = (args) => {
    try {
      execFileSync(script, args, { encoding: "utf8" });
      return null;
    } catch (err) {
      return { code: err.status, stderr: err.stderr.trim() };
    }
  };
  assert.deepStrictEqual(run(["callers", "-j", "-p", "/tmp/repo", "MySymbol"]), null); // valid argv passes
  const missing = run(["callers", "-j", "-p", "/tmp/repo"]);
  assert.deepStrictEqual(missing, {
    code: 1,
    stderr: "error: missing required argument 'symbol'",
  });
  const extra = run(["status", "-j", "/tmp/repo", "/tmp/other"]);
  assert.deepStrictEqual(extra, {
    code: 1,
    stderr: "error: too many arguments for 'status'. Expected 1 argument but got 2.",
  });
  const none = run(["files", "-j", "/tmp/repo"]);
  assert.deepStrictEqual(none, {
    code: 1,
    stderr: "error: too many arguments for 'files'. Expected 0 arguments but got 1.",
  });
});

// ---- file symbol maps and file-narrowed relations (the 1.6.4 surface) ----
//
// Text and payloads below were recorded from the real 1.6.2 CLI on this
// repository (the pinned 1.6.4 emits the same grammar and envelope) and
// shortened to the lines each case needs. `node` is the one subcommand that
// decorates stdout: whenever its cwd is a different git worktree than the
// indexed root it prefixes a one-line notice, whose closing advice differs
// between versions.
const NOTICE_162 = '⚠ CodeGraph results below come from a different git worktree (/repo), not where you\'re working (/wt) — they may reflect another branch, and symbols changed only here are missing. Run "codegraph init -i" here for a worktree-local index.';
const NOTICE_164 = '⚠ CodeGraph results below come from a different git worktree (/repo), not where you\'re working (/wt) — they may reflect another branch, and symbols changed only here are missing. The user can run "codegraph init" in this worktree for a worktree-local index.';
const SYMBOLS_FOOTER = "> Drop `symbolsOnly` (or pass `offset`/`limit`) to read the source, like Read.";
// Recorded output for src/core/change-coverage.ts, shortened to five of its 29 symbol lines (the header count is adjusted to match: the parser checks it).
const CHANGE_COVERAGE = [
  "**src/core/change-coverage.ts** — 5 symbols, used by 6 files: src/core/review-state.ts, src/core/supervisor.ts, src/codemap/codegraph-cli.ts, src/changes/git.ts, tests/unit/change-coverage.test.js, tests/integration/supervisor.test.js",
  "",
  "**Symbols**",
  "- `ChangeCoverageCounts` (interface) — :20",
  "- `hunksTotal` (property) number hunksTotal — :21",
  "- `MAX_SUMMARY_FILES` (constant) = 200 — :50",
  "- `recordRead` (method) (path: string, range: { startLine: number; endLine: number | null }): void — :79",
  "- `unreadHunks` (method) (limit: number): Array<{ path: string; hunkIndex: number }> — :118",
  "",
  SYMBOLS_FOOTER,
];
// `console.log` adds the trailing newline the real CLI emits.
const printed = (lines) => `${lines.join("\n")}\n`;
const argvLogPath = () => path.join(tmpdir(), `pir-fakebin-argv-${process.pid}-${Math.random()}.json`);
const loggedArgv = (file) => JSON.parse(readFileSync(file, "utf8"));

test("parseFileSymbols reads the node --symbols-only grammar", () => {
  const map = parseFileSymbols(printed(CHANGE_COVERAGE), "src/core/change-coverage.ts");
  assert.deepStrictEqual(map, {
    path: "src/core/change-coverage.ts",
    indexed: true,
    symbols: [
      { name: "ChangeCoverageCounts", kind: "interface", startLine: 20 },
      { name: "hunksTotal", kind: "property", startLine: 21 },
      { name: "MAX_SUMMARY_FILES", kind: "constant", startLine: 50 },
      { name: "recordRead", kind: "method", startLine: 79 },
      { name: "unreadHunks", kind: "method", startLine: 118 },
    ],
    usedBy: ["src/core/review-state.ts", "src/core/supervisor.ts", "src/codemap/codegraph-cli.ts", "src/changes/git.ts", "tests/unit/change-coverage.test.js", "tests/integration/supervisor.test.js"],
  });
  // codegraph resolves a short request against its index: the map describes the file it resolved, under the index's own spelling.
  assert.equal(parseFileSymbols(printed(CHANGE_COVERAGE), "change-coverage.ts").path, "src/core/change-coverage.ts");

  for (const notice of [NOTICE_162, NOTICE_164]) {
    const noticed = parseFileSymbols(printed([notice, "", ...CHANGE_COVERAGE]), "src/core/change-coverage.ts");
    assert.equal(noticed.path, "src/core/change-coverage.ts", "the notice is not part of the header path");
    assert.equal(noticed.symbols.length, 5);
  }

  // 1.6.4 labels test files in the header; the label is not part of the path.
  const testFile = parseFileSymbols(printed([
    "**tests/unit/codemap.test.js** · test file — 2 symbols, used by 1 file: src/a.ts", "", "**Symbols**",
    "- `fake` (function) (spec: string): string — :10", "- `CLI_SPEC` (constant) — :22", "", SYMBOLS_FOOTER,
  ]), "tests/unit/codemap.test.js");
  assert.deepStrictEqual(testFile, {
    path: "tests/unit/codemap.test.js", indexed: true,
    symbols: [{ name: "fake", kind: "function", startLine: 10 }, { name: "CLI_SPEC", kind: "constant", startLine: 22 }],
    usedBy: ["src/a.ts"],
  });

  // More than 200 nodes (recorded: a 300-symbol file): the listing stops and the rest are only counted.
  const capped = parseFileSymbols(printed([
    "**src/many.ts** — 300 symbols, no other indexed file depends on it", "", "**Symbols**",
    "- `fn1` (function) (a: number, b: string): number — :1", "- `fn2` (function) (a: number, b: string): number — :2", "- … +298 more", "", SYMBOLS_FOOTER,
  ]), "src/many.ts");
  assert.deepStrictEqual(capped, {
    path: "src/many.ts", indexed: true,
    symbols: [{ name: "fn1", kind: "function", startLine: 1 }, { name: "fn2", kind: "function", startLine: 2 }],
    usedBy: [],
  });

  // No symbols at all is an indexed file with an empty map, not a missing one.
  const empty = parseFileSymbols(printed(["**src/empty.ts** — 0 symbols, used by 1 file: src/b.ts", "", "_No indexed symbols in this file._", "", SYMBOLS_FOOTER]), "src/empty.ts");
  assert.deepStrictEqual(empty, { path: "src/empty.ts", indexed: true, symbols: [], usedBy: ["src/b.ts"] });

  // Only the first 8 dependents are listed; the `+K more` tail is a count, not a path.
  const usedBy = parseFileSymbols(printed([
    "**src/core/mod.ts** — 1 symbol, used by 9 files: a.ts, b.ts, c.ts, d.ts, e.ts, f.ts, g.ts, h.ts, +1 more", "", "**Symbols**", "- `mod` (function) — :1", "", SYMBOLS_FOOTER,
  ]), "src/core/mod.ts");
  assert.deepStrictEqual(usedBy.usedBy, ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts"]);

  // Unknown file: a valid answer, reported as not indexed under the requested path.
  assert.deepStrictEqual(
    parseFileSymbols('No indexed file matches "docs/README.md". Codegraph indexes source files; configs/docs it doesn\'t parse won\'t appear — Read those directly.\n', "docs/README.md"),
    { path: "docs/README.md", indexed: false, symbols: [], usedBy: [] },
  );

  // Names and signatures are arbitrary text: parse from the right, and take the kind from the first `(<word>)` after the name.
  const tricky = parseFileSymbols(printed([
    "**src/kinds.ts** — 4 symbols, no other indexed file depends on it", "", "**Symbols**",
    "- `Id` (type_alias) string | number — :3",
    "- `Green` (enum_member) — :7",
    "- `weird` (function) { a: `t` (u) — :12 } — :30",
    "- `spaced` (function)  — :31",
    "", SYMBOLS_FOOTER,
  ]), "src/kinds.ts");
  assert.deepStrictEqual(tricky.symbols, [
    { name: "Id", kind: "type_alias", startLine: 3 },
    { name: "Green", kind: "enum_member", startLine: 7 },
    { name: "weird", kind: "function", startLine: 30 },
    { name: "spaced", kind: "function", startLine: 31 },
  ]);
});

test("parseFileSymbols rejects output that leaves the grammar with bad_output", () => {
  const badOutput = (text, path = "src/a.ts") =>
    assert.throws(() => parseFileSymbols(text, path), (err) => err instanceof CodeMapError && err.kind === "bad_output", text.slice(0, 60));

  // An ambiguous short path names its candidates so the caller can pass a longer one.
  assert.throws(
    () => parseFileSymbols('"same.ts" matches 2 indexed files — pass a longer path:\n\n- pkg/deep/same.ts\n- pkg/same.ts\n', "same.ts"),
    (err) => err instanceof CodeMapError && err.kind === "bad_output" && /pass a longer path/.test(err.message) && /pkg\/deep\/same\.ts/.test(err.message) && /pkg\/same\.ts/.test(err.message),
  );
  // codegraph caps a result at 15,000 characters: a file with long signatures is cut mid-listing and the marker replaces the footer.
  assert.throws(
    () => parseFileSymbols(printed(["**src/big.ts** — 120 symbols, no other indexed file depends on it", "", "**Symbols**", "- `big1` (function) (arg: string): void — :1", "", "... (output truncated)"]), "src/big.ts"),
    (err) => err instanceof CodeMapError && err.kind === "bad_output" && /truncated/.test(err.message),
  );
  // An initialized index with nothing in it.
  badOutput("No files indexed. Run `codegraph index` first.\n");

  for (const text of [
    "hello\n", "", "\n", "\n\n",
    // No header.
    printed(["**Symbols**", "- `a` (function) — :1", "", SYMBOLS_FOOTER]),
    printed(["", ...CHANGE_COVERAGE]),
    // No blank line after the header.
    printed([CHANGE_COVERAGE[0], "**Symbols**", ...CHANGE_COVERAGE.slice(2)]),
    // The header's dependency summary has an unknown shape.
    printed(["**src/a.ts** — 1 symbol, used by nobody", "", "**Symbols**", "- `a` (function) — :1", "", SYMBOLS_FOOTER]),
    // No Symbols block under a non-zero header.
    printed(["**src/a.ts** — 1 symbol, no other indexed file depends on it", "", "- `a` (function) — :1", "", SYMBOLS_FOOTER]),
    printed(["**src/a.ts** — 3 symbols, no other indexed file depends on it", "", "_No indexed symbols in this file._", "", SYMBOLS_FOOTER]),
    // The header count does not match what was listed.
    printed(["**src/a.ts** — 2 symbols, no other indexed file depends on it", "", "**Symbols**", "- `a` (function) — :1", "", SYMBOLS_FOOTER]),
    printed(["**src/a.ts** — 1 symbol, no other indexed file depends on it", "", "**Symbols**", "- `a` (function) — :1", "- `b` (function) — :2", "", SYMBOLS_FOOTER]),
    // A line that is not a symbol where a symbol is expected.
    printed(["**src/a.ts** — 1 symbol, no other indexed file depends on it", "", "**Symbols**", "- not a symbol", "", SYMBOLS_FOOTER]),
    printed(["**src/a.ts** — 1 symbol, no other indexed file depends on it", "", "**Symbols**", "- `a` (function) — :1", "call site line 3", "", SYMBOLS_FOOTER]),
    printed(["**src/a.ts** — 1 symbol, no other indexed file depends on it", "", "**Symbols**", "- `a` (function)", "", SYMBOLS_FOOTER]),
    // The `+K more` tail closes the listing.
    printed(["**src/a.ts** — 300 symbols, no other indexed file depends on it", "", "**Symbols**", "- … +299 more", "- `b` (function) — :2", "", SYMBOLS_FOOTER]),
    // No footer, or content after it.
    printed(["**src/a.ts** — 1 symbol, no other indexed file depends on it", "", "**Symbols**", "- `a` (function) — :1", ""]),
    printed(["**src/a.ts** — 1 symbol, no other indexed file depends on it", "", "**Symbols**", "- `a` (function) — :1", "", SYMBOLS_FOOTER, "", "(Note: 2 file(s) elsewhere in this project are pending index sync but were not referenced above:)"]),
    // A line ahead of the payload that is not the recorded cross-worktree notice.
    printed([NOTICE_162.replace("come from a different git worktree", "were served from a stale index"), "", ...CHANGE_COVERAGE]),
  ]) badOutput(text);
});

test("fileSymbols passes exactly the flags codegraph 1.6.4 accepts for node", async () => {
  const argvLog = argvLogPath();
  const { binDir } = makeFakeCodegraph({ node: { stdout: printed(CHANGE_COVERAGE), argvLog } });
  await withPath(binDir, async () => {
    const map = await new CodeGraphCliAdapter("/tmp/repo").fileSymbols("src/core/change-coverage.ts");
    assert.equal(map.symbols.length, 5);
    // `node` has no JSON mode: -p/-f/--symbols-only with no positional name is the whole surface this call needs.
    assert.deepStrictEqual(loggedArgv(argvLog), { sub: "node", rest: ["-p", "/tmp/repo", "-f", "src/core/change-coverage.ts", "--symbols-only"] });
  });
});

test("fileSymbols classifies node's not-initialized and failure exits like the JSON commands", async () => {
  const missing = makeFakeCodegraph({
    node: { exit: 1, stderr: "CodeGraph isn't available here — no .codegraph/ index exists in /tmp/repo. (The project owner can enable CodeGraph with 'codegraph init'.)\n" },
  });
  await withPath(missing.binDir, async () => {
    await assert.rejects(
      () => new CodeGraphCliAdapter("/tmp/repo").fileSymbols("src/a.ts"),
      (err) => err instanceof CodeMapError && err.kind === "not_initialized",
    );
  });
  const crashed = makeFakeCodegraph({ node: { exit: 1, stderr: "error: unknown option '--symbols-only'\n" } });
  await withPath(crashed.binDir, async () => {
    // An older CLI without --symbols-only fails loudly as `failed`, not as a usable empty map.
    await assert.rejects(
      () => new CodeGraphCliAdapter("/tmp/repo").fileSymbols("src/a.ts"),
      (err) => err instanceof CodeMapError && err.kind === "failed" && /unknown option '--symbols-only'/.test(err.message),
    );
  });
});

test("DegradedCodeMap.fileSymbols reports structural queries unavailable like its siblings", async () => {
  const { DegradedCodeMap } = await import("../../dist/codemap/provider.js");
  await assert.rejects(
    () => new DegradedCodeMap("/tmp/repo", "codegraph CLI not available").fileSymbols("src/a.ts"),
    (err) => err instanceof CodeMapError && err.kind === "not_initialized" && err.message === "structural queries unavailable (codegraph CLI not available)",
  );
});

// Relation envelopes, recorded from the real CLI: the rows that carry ids live under `definitions[]` next to the edges they were reached through, and the top-level list repeats them without ids.
const RECORD_READ = "method:603895202d0ab29b72e2772f60a060d9";
const FIND_ISSUES = "function:be0fac620ddc1b032e064dc7411c2fce";
const RECORD_HUNK = "method:1e9eaa26f2f0e6a26f2d3e3b3a0a1b2c";
const RECORD_READ_DEFINITION = { name: "recordRead", kind: "method", filePath: "src/core/change-coverage.ts", startLine: 79, id: RECORD_READ, qualifiedName: "ChangeCoverage::recordRead", language: "typescript" };
const supervisorRow = (id, name, startLine) => ({ id, name, kind: "function", filePath: "src/core/supervisor.ts", startLine, relationships: ["calls"] });
const callEdge = (source, target, line) => ({ source, target, kind: "calls", metadata: { confidence: 0.9, resolvedBy: "instance-method", refName: "changeCoverage.recordRead" }, line, column: 62, provenance: null });
const relationEnvelope = (direction, rows, edges, extra = {}) => ({
  symbol: "recordRead",
  targets: [RECORD_READ_DEFINITION],
  ambiguous: false,
  aggregation: "definition",
  file: "src/core/change-coverage.ts",
  filteredOut: false,
  ...extra,
  definitions: [{ definition: RECORD_READ_DEFINITION, roots: [RECORD_READ], [direction]: rows, edges, total: rows.length, limit: 20, truncated: false }],
  [direction]: rows.map(({ id, ...row }) => row),
  total: rows.length,
  limit: 20,
  truncated: false,
});
const findIssues = { name: "findIssues", qualifiedName: "findIssues", kind: "function", filePath: "src/core/supervisor.ts", startLine: 483 };

test("relations narrowed by file join call-site lines from edges and drop unions that answer a different question", async () => {
  const argvLog = argvLogPath();
  const { binDir } = makeFakeCodegraph({
    callers: { json: relationEnvelope("callers", [supervisorRow(FIND_ISSUES, "findIssues", 483)], [callEdge(FIND_ISSUES, RECORD_READ, 689)]), argvLog },
  });
  await withPath(binDir, async () => {
    const adapter = new CodeGraphCliAdapter("/tmp/repo");
    assert.deepStrictEqual(await adapter.callers("recordRead", { file: "src/core/change-coverage.ts" }), [{ ...findIssues, callLine: 689 }]);
    assert.deepStrictEqual(loggedArgv(argvLog), { sub: "callers", rest: ["recordRead", "-p", "/tmp/repo", "-l", "20", "-f", "src/core/change-coverage.ts", "-j"] });
    // Without a file the flag set is the one every supported version accepts.
    assert.deepStrictEqual(await adapter.callers("recordRead"), [{ ...findIssues, callLine: 689 }]);
    assert.deepStrictEqual(loggedArgv(argvLog), { sub: "callers", rest: ["recordRead", "-p", "/tmp/repo", "-l", "20", "-j"] });
  });

  // A row reached through several edges gets the lowest line; a row whose edge carries no located line gets none.
  const sites = makeFakeCodegraph({
    callers: { json: relationEnvelope("callers", [supervisorRow(FIND_ISSUES, "findIssues", 483), supervisorRow(RECORD_HUNK, "recordHunk", 72)], [callEdge(FIND_ISSUES, RECORD_READ, 700), callEdge(FIND_ISSUES, RECORD_READ, 689), { source: RECORD_HUNK, target: RECORD_READ, kind: "calls", metadata: { confidence: 0.9, resolvedBy: "instance-method", refName: "changeCoverage.recordHunk" }, column: 62, provenance: null }]) },
  });
  await withPath(sites.binDir, async () => {
    assert.deepStrictEqual(await new CodeGraphCliAdapter("/tmp/repo").callers("recordRead"), [
      { ...findIssues, callLine: 689 },
      { ...findIssues, name: "recordHunk", qualifiedName: "recordHunk", startLine: 72 },
    ]);
  });

  // Callees are the target side of the edge: the line is where the queried definition calls them.
  const callees = makeFakeCodegraph({
    callees: { json: relationEnvelope("callees", [{ id: RECORD_HUNK, name: "recordHunk", kind: "method", filePath: "src/core/change-coverage.ts", startLine: 72 }], [callEdge(RECORD_READ, RECORD_HUNK, 66)]) },
  });
  await withPath(callees.binDir, async () => {
    assert.deepStrictEqual(await new CodeGraphCliAdapter("/tmp/repo").callees("recordRead", { file: "src/core/change-coverage.ts" }), [
      { name: "recordHunk", qualifiedName: "recordHunk", kind: "method", filePath: "src/core/change-coverage.ts", startLine: 72, callLine: 66 },
    ]);
  });

  // `filteredOut`: the file matched no definition, so the rows describe a different one (recorded: callers recordRead -f src/core/supervisor.ts).
  const filteredOut = makeFakeCodegraph({
    callers: { json: relationEnvelope("callers", [supervisorRow(FIND_ISSUES, "findIssues", 483)], [callEdge(FIND_ISSUES, RECORD_READ, 689)], { file: "src/core/supervisor.ts", filteredOut: true, note: 'no definition of "recordRead" matches file "src/core/supervisor.ts" — showing all definitions instead.' }) },
  });
  await withPath(filteredOut.binDir, async () => {
    assert.deepStrictEqual(await new CodeGraphCliAdapter("/tmp/repo").callers("recordRead", { file: "src/core/supervisor.ts" }), []);
  });

  // `ambiguous`: a bare name with several definitions walks all of them (recorded: callers constructor -l 3).
  const constructorDefinition = (owner, filePath) => ({ name: "constructor", kind: "method", filePath, startLine: 9, id: `method:${owner}`, qualifiedName: `${owner}::constructor`, language: "typescript" });
  const ambiguous = makeFakeCodegraph({
    callers: { json: {
      symbol: "constructor", targets: [constructorDefinition("Budget", "src/core/budget.ts"), constructorDefinition("ApiError", "src/core/errors.ts")],
      ambiguous: true, aggregation: "union", file: undefined, filteredOut: false,
      definitions: [constructorDefinition("Budget", "src/core/budget.ts"), constructorDefinition("ApiError", "src/core/errors.ts")].map((definition) => ({ definition, roots: [definition.id], callers: [supervisorRow(FIND_ISSUES, "findIssues", 483)], edges: [callEdge(FIND_ISSUES, definition.id, 483)], total: 1, limit: 3, truncated: false })),
      callers: [{ name: "findIssues", kind: "function", filePath: "src/core/supervisor.ts", startLine: 483 }], total: 1, limit: 3, truncated: false,
    } },
  });
  await withPath(ambiguous.binDir, async () => {
    assert.deepStrictEqual(await new CodeGraphCliAdapter("/tmp/repo").callers("constructor"), []);
  });

  // The limit caps the rows an adapter returns, as it caps the CLI's.
  const capped = makeFakeCodegraph({
    callers: { json: relationEnvelope("callers", [supervisorRow("a", "a", 1), supervisorRow("b", "b", 2), supervisorRow("c", "c", 3)], [callEdge("a", RECORD_READ, 11), callEdge("b", RECORD_READ, 22), callEdge("c", RECORD_READ, 33)]) },
  });
  await withPath(capped.binDir, async () => {
    assert.deepStrictEqual(await new CodeGraphCliAdapter("/tmp/repo").callers("recordRead", { limit: 2 }), [
      { ...findIssues, name: "a", qualifiedName: "a", startLine: 1, callLine: 11 },
      { ...findIssues, name: "b", qualifiedName: "b", startLine: 2, callLine: 22 },
    ]);
  });

  // The pre-1.6.2 envelope has no per-definition rows: still a usable list, just without call sites.
  const legacy = makeFakeCodegraph({ callers: { json: { symbol: "recordRead", callers: [{ name: "findIssues", kind: "function", filePath: "src/core/supervisor.ts", startLine: 483 }] } } });
  await withPath(legacy.binDir, async () => {
    assert.deepStrictEqual(await new CodeGraphCliAdapter("/tmp/repo").callers("recordRead", { file: "src/core/change-coverage.ts" }), [findIssues]);
  });
});

test("dependents narrowed by file walk one definition and carry the referencing line", async () => {
  // Recorded: impact createCodeMap -f src/codemap/provider.ts -d 1. Affected rows are the sources of the listed edges; the definition itself is affected without an edge.
  const createCodeMap = { name: "createCodeMap", kind: "function", filePath: "src/codemap/provider.ts", startLine: 134, id: "function:5ffc9249df1be637fca5e4efadc556ed", qualifiedName: "createCodeMap", language: "typescript" };
  const contextTs = { id: "file:src/app/context.ts", name: "context.ts", kind: "file", filePath: "src/app/context.ts", startLine: 1 };
  const argvLog = argvLogPath();
  const { binDir } = makeFakeCodegraph({
    impact: { json: {
      symbol: "createCodeMap", depth: 1, targets: [createCodeMap], ambiguous: false, aggregation: "definition", file: "src/codemap/provider.ts", filteredOut: false,
      definitions: [{ definition: createCodeMap, roots: [createCodeMap.id], nodeCount: 2, edgeCount: 1, affected: [{ id: createCodeMap.id, name: "createCodeMap", kind: "function", filePath: "src/codemap/provider.ts", startLine: 134 }, contextTs], edges: [{ source: contextTs.id, target: createCodeMap.id, kind: "imports", line: 2, column: 1 }] }],
      nodeCount: 2, edgeCount: 1, affected: [{ name: "createCodeMap", kind: "function", filePath: "src/codemap/provider.ts", startLine: 134 }, { name: "context.ts", kind: "file", filePath: "src/app/context.ts", startLine: 1 }],
    }, argvLog },
  });
  await withPath(binDir, async () => {
    assert.deepStrictEqual(await new CodeGraphCliAdapter("/tmp/repo").dependents("createCodeMap", { depth: 1, file: "src/codemap/provider.ts" }), [
      { name: "createCodeMap", qualifiedName: "createCodeMap", kind: "function", filePath: "src/codemap/provider.ts", startLine: 134 },
      { name: "context.ts", qualifiedName: "context.ts", kind: "file", filePath: "src/app/context.ts", startLine: 1, callLine: 2 },
    ]);
    assert.deepStrictEqual(loggedArgv(argvLog), { sub: "impact", rest: ["createCodeMap", "-p", "/tmp/repo", "-d", "1", "-f", "src/codemap/provider.ts", "-j"] });
  });
});

test("searchSymbols narrowed by file keeps only that file's hits out of a wider page", async () => {
  const argvLog = argvLogPath();
  const hit = (name, qualifiedName, filePath, startLine) => ({ node: { kind: "method", name, qualifiedName, filePath, startLine, language: "typescript" }, score: 101 });
  const { binDir } = makeFakeCodegraph({
    query: {
      argvLog,
      json: [hit("constructor", "ChangeCoverage::constructor", "src/core/change-coverage.ts", 57), hit("constructor", "UserBackgroundError::constructor", "src/core/user-background.ts", 9), hit("constructor", "AuditScopeError::constructor", "src/core/supervisor.ts", 1016)],
    },
  });
  await withPath(binDir, async () => {
    const adapter = new CodeGraphCliAdapter("/tmp/repo");
    assert.deepStrictEqual((await adapter.searchSymbols("constructor", { file: "src/core/change-coverage.ts" })).map((symbol) => symbol.qualifiedName), ["ChangeCoverage::constructor"]);
    // `query` has no file flag (the fake rejects -f like commander would): the narrowing is a wider page filtered by the adapter.
    assert.deepStrictEqual(loggedArgv(argvLog), { sub: "query", rest: ["constructor", "-p", "/tmp/repo", "-l", "200", "-j"] });
    // Same match as a relation --file: a leading ./ and a path suffix both resolve.
    assert.equal((await adapter.searchSymbols("constructor", { file: "./change-coverage.ts" })).length, 1);
    assert.equal((await adapter.searchSymbols("constructor", { file: "core/change-coverage.ts" })).length, 1);
    // A file that defines none of the name is an empty answer, never the unfiltered page.
    assert.deepStrictEqual(await adapter.searchSymbols("constructor", { file: "src/codemap/provider.ts" }), []);
    // Un-narrowed searches keep the caller's own limit.
    assert.equal((await adapter.searchSymbols("constructor", { limit: 2 })).length, 2);
    assert.deepStrictEqual(loggedArgv(argvLog), { sub: "query", rest: ["constructor", "-p", "/tmp/repo", "-l", "2", "-j"] });
    // A caller asking for more than the scan page still gets at least that page.
    await adapter.searchSymbols("constructor", { file: "src/core/change-coverage.ts", limit: 500 });
    assert.deepStrictEqual(loggedArgv(argvLog).rest, ["constructor", "-p", "/tmp/repo", "-l", "500", "-j"]);
  });
});
