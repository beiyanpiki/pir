import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { renderFindResultText } from "../../dist/app/output.js";
import { createTempGitRepo } from "../fixtures/helpers.js";

/**
 * The `--slices` switch of the large-change slice fan-out (ADR 0027) at the CLI boundary, through the built binary: its help, the usage errors, and the lines a failed slice leaves in the text report. The fan-out itself is covered model-free in slice-fanout.test.js.
 */

const execFileAsync = promisify(execFile);
const CLI = path.resolve("dist/cli/cli.js");
// Keep the CLI away from the developer's real ~/.pir/config.json.
const CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "pir-slices-cli-cfg-"));

async function pir(args, opts = {}) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd ?? process.cwd(),
    encoding: "utf8",
    env: { ...process.env, PIR_CONFIG_DIR: CONFIG_DIR, PIR_NO_WIZARD: "1", ...opts.env },
  });
  return { stdout, stderr, code: 0 };
}

async function pirExpectFail(args, opts = {}) {
  try {
    await pir(args, opts);
  } catch (err) {
    return { stderr: err.stderr ?? "", stdout: err.stdout ?? "", code: err.code ?? 1 };
  }
  throw new Error(`expected failure: pir ${args.join(" ")}`);
}

test("--slices: find's help documents the switch, its default and what it does", async () => {
  const find = await pir(["find", "--help"]);
  assert.match(find.stdout, /--slices <mode>\s+large-change slice fan-out/);
  assert.match(find.stdout, /auto \(default\) or off; find only/);
  assert.match(find.stdout, /at most 4 at a time; --angles is then skipped/);
});

test("--slices: a value other than auto or off is a usage error, before any run exists", async () => {
  const repo = createTempGitRepo("pir-slices-cli-");
  try {
    for (const bad of ["on", "AUTO", "true", " ", ""]) {
      const usage = await pirExpectFail(["find", "--slices", bad, "--cwd", repo.dir]);
      assert.equal(usage.code, 2, `--slices ${JSON.stringify(bad)} must be a usage error`);
      assert.match(usage.stderr, /invalid --slices: .* \("auto" or "off"\)/);
    }
    // The flag takes a value: the parser refuses a command that ends with it.
    const missing = await pirExpectFail(["find", "--cwd", repo.dir, "--slices"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /missing value for --slices/);
  } finally {
    repo.cleanup();
  }
});

test("--slices is a find-only flag: audit, find --preview and summarize reject it as a usage error", async () => {
  const repo = createTempGitRepo("pir-slices-cli-only-");
  try {
    const audit = await pirExpectFail(["audit", "--slices", "off", "--cwd", repo.dir]);
    assert.equal(audit.code, 2);
    assert.match(audit.stderr, /--slices is a find-only flag/);

    const preview = await pirExpectFail(["find", "--preview", "--slices", "off", "--cwd", repo.dir]);
    assert.equal(preview.code, 2);
    assert.match(preview.stderr, /find --preview previews the file selection only; --slices shapes a real run/);

    const summary = await pirExpectFail(["summarize", "--slices", "off", "--cwd", repo.dir]);
    assert.equal(summary.code, 2);
    assert.match(summary.stderr, /--slices shapes a find\/audit run; summarize runs one session with no such knobs/);
  } finally {
    repo.cleanup();
  }
});

test("the text report names every slice whose review did not complete, under the incomplete line, saying what became of its diff; a run without one prints nothing about slices", () => {
  const base = { degraded: false, rounds: [{ round: 1, fresh: 0, confirmed: 0, rejected: 0, uncertain: 0 }, { round: 2, fresh: 0, confirmed: 0, rejected: 0, uncertain: 0 }], findings: [], stoppedBecause: "reviewer signaled completion" };
  const plain = renderFindResultText(base);
  assert.equal(plain.includes("slice"), false);
  const report = renderFindResultText({
    ...base,
    incomplete: true,
    sliceFailures: [
      // A coverage pass delivered the first slice's diff; a budget ended the run before one could run for the second.
      { slice: 2, files: ["src/f02.ts", "src/f03.ts"], error: "reviewer did not call finish_round; round incomplete", unreadHunks: 0 },
      { slice: 5, files: ["src/f08.ts"], error: "not started: token budget exhausted (max tokens)", unreadHunks: 3 },
    ],
  });
  const lines = report.split("\n");
  const incompleteAt = lines.indexOf("review incomplete: remaining work or verification errors; this is not a clean review");
  assert.ok(incompleteAt !== -1);
  // The line is true in both cases (dogfood F-241): it never promises a pass for a diff that reached nobody.
  assert.deepEqual(lines.slice(incompleteAt + 1, incompleteAt + 3), [
    "slice 2 not reviewed (src/f02.ts, src/f03.ts): reviewer did not call finish_round; round incomplete — its diff reached coverage passes or other sessions' reads only; no session reviewed it as its own",
    "slice 5 not reviewed (src/f08.ts): not started: token budget exhausted (max tokens) — 3 hunk(s) of its diff reached no session",
  ]);
  assert.equal(lines.filter((line) => line.startsWith("slice ")).length, 2, "one line a failed slice");
});
