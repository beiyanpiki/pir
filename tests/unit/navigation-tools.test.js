import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createFindSymbolTool, createFindCallersTool, createFindCalleesTool, createFindReferencesTool,
} from "../../dist/tools/review-tools.js";

// `renderSymbols` and `navigationResult` are module-private, so the find_*
// tools' text output is the surface covered here: every assertion goes through
// `execute` against a recording stand-in for the structural index. Rows and
// lines are the ones the real index reports for this repository
// (callers recordRead -f src/core/change-coverage.ts -> findIssues, call site
// line 689).
const PROVENANCE = "provenance: unpinned codegraph structural index; navigation only, not evidence of the reviewed snapshot. Verify paths and lines with read_code at head/base/merge-base.";
const findIssues = { name: "findIssues", qualifiedName: "findIssues", kind: "function", filePath: "src/core/supervisor.ts", startLine: 483 };
const findIssuesSite = { ...findIssues, callLine: 689 };

// A structural index that records every call and answers from `results`.
function recordingCodeMap(results = {}) {
  const calls = [];
  const record = (method) => async (...args) => {
    calls.push({ method, args });
    return results[method] ? results[method](...args) : [];
  };
  const codeMap = {
    kind: "codegraph", structuralQueries: true,
    searchSymbols: record("searchSymbols"), callers: record("callers"),
    callees: record("callees"), dependents: record("dependents"),
  };
  return { ctx: { repoRoot: "/repo", headCommit: "head", codeMap, memory: null }, calls };
}

const findFactories = [createFindSymbolTool, createFindCallersTool, createFindCalleesTool, createFindReferencesTool];

test("find_callers/find_callees rows show the call-site line the index reports", async () => {
  const { ctx } = recordingCodeMap({
    callers: async () => [findIssuesSite],
    callees: async () => [{ ...findIssuesSite, signature: "findIssues(options: FindOptions): Promise<Finding[]>" }],
  });
  const callers = (await createFindCallersTool(ctx).execute({ symbol: "recordRead" })).text;
  assert.equal(callers, `${PROVENANCE}\nfindIssues [function] src/core/supervisor.ts:483 · call site line 689`);
  // The call site sits between the definition site and the signature.
  const callees = (await createFindCalleesTool(ctx).execute({ symbol: "createCodeMap" })).text;
  assert.equal(callees, `${PROVENANCE}\nfindIssues [function] src/core/supervisor.ts:483 · call site line 689 — findIssues(options: FindOptions): Promise<Finding[]>`);
});

test("rows without a call site render exactly as before", async () => {
  const { ctx } = recordingCodeMap({
    callers: async () => [findIssues, { ...findIssues, qualifiedName: "Reviewer.run", startLine: 96, signature: "async run(): Promise<void>" }],
  });
  const text = (await createFindCallersTool(ctx).execute({ symbol: "recordRead" })).text;
  assert.equal(text, `${PROVENANCE}\nfindIssues [function] src/core/supervisor.ts:483\nReviewer.run [function] src/core/supervisor.ts:96 — async run(): Promise<void>`);
  assert.equal((await createFindCallersTool(recordingCodeMap().ctx).execute({ symbol: "recordRead" })).text, `${PROVENANCE}\nNo results.`);
});

test("find_references lists each reference once and keeps its call site", async () => {
  // The same direct caller arrives through both callers and dependents.
  const { ctx } = recordingCodeMap({
    callers: async () => [findIssuesSite],
    dependents: async () => [findIssuesSite, { name: "context.ts", qualifiedName: "context.ts", kind: "file", filePath: "src/app/context.ts", startLine: 1, callLine: 2 }],
  });
  const text = (await createFindReferencesTool(ctx).execute({ symbol: "createCodeMap" })).text;
  assert.equal(text, [
    PROVENANCE,
    "findIssues [function] src/core/supervisor.ts:483 · call site line 689",
    "context.ts [file] src/app/context.ts:1 · call site line 2",
  ].join("\n"));
});

test("each find_* tool forwards file to the index as opts.file", async () => {
  const cases = [
    [createFindSymbolTool, { query: "constructor", file: "src/core/change-coverage.ts" }, [
      { method: "searchSymbols", args: ["constructor", { kind: undefined, file: "src/core/change-coverage.ts" }] },
    ]],
    [createFindCallersTool, { symbol: "constructor", file: "src/core/change-coverage.ts" }, [
      { method: "callers", args: ["constructor", { file: "src/core/change-coverage.ts" }] },
    ]],
    // Spellings safeResolve accepts are forwarded in their clean repository-relative form.
    [createFindCalleesTool, { symbol: "recordRead", file: "./src/core/change-coverage.ts" }, [
      { method: "callees", args: ["recordRead", { file: "src/core/change-coverage.ts" }] },
    ]],
    [createFindReferencesTool, { symbol: "recordRead", file: "src//./change-coverage.ts" }, [
      { method: "callers", args: ["recordRead", { file: "src/change-coverage.ts" }] },
      { method: "dependents", args: ["recordRead", { depth: 1, file: "src/change-coverage.ts" }] },
    ]],
  ];
  for (const [factory, params, expected] of cases) {
    const { ctx, calls } = recordingCodeMap();
    await factory(ctx).execute(params);
    assert.deepStrictEqual(calls, expected, factory.name);
  }
  // Without file the option is left unset, so nothing is narrowed.
  const { ctx, calls } = recordingCodeMap();
  await createFindCallersTool(ctx).execute({ symbol: "recordRead" });
  assert.deepStrictEqual(calls, [{ method: "callers", args: ["recordRead", { file: undefined }] }]);
  // 1024 characters is the accepted maximum.
  const long = "x".repeat(1024);
  const longest = recordingCodeMap();
  await createFindCallersTool(longest.ctx).execute({ symbol: "recordRead", file: long });
  assert.deepStrictEqual(longest.calls, [{ method: "callers", args: ["recordRead", { file: long }] }]);
});

test("each find_* tool rejects an invalid file before the index is asked", async () => {
  const invalid = ["", ".", "..", "../a.ts", "src/..", "src/../src/a.ts", "/etc/passwd", "C:\\secret", "C:secret", "src\\..\\a.ts", "src/a\0.ts", "x".repeat(1025), 42, null];
  for (const factory of findFactories) {
    for (const file of invalid) {
      const { ctx, calls } = recordingCodeMap();
      const result = await factory(ctx).execute({ query: "recordRead", symbol: "recordRead", file });
      assert.match(result.text, /^ERROR \(find_\w+\): (file must be a repository-relative path of at most 1024 characters|invalid repository-relative file)$/, `${factory.name} ${JSON.stringify(file)}`);
      assert.deepStrictEqual(calls, [], `${factory.name} must reject ${JSON.stringify(file)} before querying`);
    }
  }
});

test("find_* tools declare file and describe it as narrowing a common name", () => {
  for (const factory of findFactories) {
    const tool = factory(recordingCodeMap().ctx);
    assert.equal(tool.parameters.properties.file.type, "string", tool.name);
    assert.equal(tool.parameters.properties.file.maxLength, 1024, tool.name);
    assert.ok(!(tool.parameters.required ?? []).includes("file"), `${tool.name} file must stay optional`);
    assert.match(tool.description, /`file` narrows/, `${tool.name} description must say what file narrows`);
  }
});
