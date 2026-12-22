import { test } from "node:test";
import assert from "node:assert/strict";
import { maxTokensFlag, parseArgs, verifyConcurrencyFlag } from "../../dist/cli/executor.js";

test("parseArgs accepts --flag=value for value flags", () => {
  const { positional, flags } = parseArgs(["find", "--repo=demo", "--base=origin/main", "--json"]);
  assert.deepEqual(positional, ["find"]);
  assert.equal(flags.get("--repo"), "demo");
  assert.equal(flags.get("--base"), "origin/main");
  assert.equal(flags.get("--json"), true);
});

test("parseArgs parses --max-findings in both forms", () => {
  const { flags } = parseArgs(["find", "--max-findings", "5"]);
  assert.equal(flags.get("--max-findings"), "5");
  const eq = parseArgs(["find", "--max-findings=3"]);
  assert.equal(eq.flags.get("--max-findings"), "3");
});

test("parseArgs keeps values containing '=' intact", () => {
  const { flags } = parseArgs(["feedback", "F-1", "expected", "--note=a=b"]);
  assert.equal(flags.get("--note"), "a=b");
});

test("parseArgs two-token form still works and errors on missing value", () => {
  const { flags } = parseArgs(["find", "--base", "HEAD^"]);
  assert.equal(flags.get("--base"), "HEAD^");
  assert.throws(() => parseArgs(["find", "--base"]), /missing value/);
});

test("parseArgs: --flag=value on a non-value flag stays a distinct boolean flag", () => {
  const { flags } = parseArgs(["find", "--json=whatever"]);
  assert.equal(flags.get("--json=whatever"), true);
  assert.equal(flags.get("--json"), undefined);
});

test("parseArgs parses --plugins in both forms", () => {
  const { flags } = parseArgs(["find", "--plugins", "golang,react"]);
  assert.equal(flags.get("--plugins"), "golang,react");
  const eq = parseArgs(["find", "--plugins=none"]);
  assert.equal(eq.flags.get("--plugins"), "none");
});

test("maxTokensFlag: positive integer, literal unlimited -> null, garbage rejected", () => {
  assert.equal(maxTokensFlag(new Map()), undefined);
  assert.equal(maxTokensFlag(new Map([["--max-tokens", "500000"]])), 500000);
  assert.equal(maxTokensFlag(new Map([["--max-tokens", "unlimited"]])), null);
  assert.equal(maxTokensFlag(new Map([["--max-tokens", "UNLIMITED"]])), null);
  assert.equal(maxTokensFlag(new Map([["--max-tokens", " Unlimited "]])), null);
  for (const bad of ["0", "-3", "1.5", "many", ""]) {
    assert.throws(
      () => maxTokensFlag(new Map([["--max-tokens", bad]])),
      new RegExp(`invalid --max-tokens: ${bad} \\(positive integer or "unlimited" required\\)`),
    );
  }
  // A valueless flag is a parse-level boolean; it must not silently mean 1.
  assert.throws(() => maxTokensFlag(new Map([["--max-tokens", true]])), /invalid --max-tokens: a value is required/);
  // End-to-end through the real parser: both spellings reach the helper.
  assert.equal(maxTokensFlag(parseArgs(["find", "--max-tokens", "unlimited"]).flags), null);
  assert.equal(maxTokensFlag(parseArgs(["find", "--max-tokens=250000"]).flags), 250000);
});

test("verifyConcurrencyFlag: flag > PIR_VERIFY_CONCURRENCY env > undefined", () => {
  assert.equal(verifyConcurrencyFlag(parseArgs(["find"]).flags, {}), undefined);
  assert.equal(verifyConcurrencyFlag(parseArgs(["find"]).flags, { PIR_VERIFY_CONCURRENCY: "4" }), 4);
  assert.equal(
    verifyConcurrencyFlag(parseArgs(["find", "--verify-concurrency", "2"]).flags, { PIR_VERIFY_CONCURRENCY: "4" }),
    2,
    "the flag wins over the env",
  );
  assert.equal(verifyConcurrencyFlag(parseArgs(["find", "--verify-concurrency=8"]).flags, {}), 8);
});

test("verifyConcurrencyFlag rejects out-of-range and non-integer values as usage errors", () => {
  for (const bad of ["0", "-1", "9", "1.5", "abc", ""]) {
    assert.throws(
      () => verifyConcurrencyFlag(parseArgs(["find", "--verify-concurrency", bad]).flags, {}),
      new RegExp(`invalid --verify-concurrency: ${bad}`),
    );
    assert.throws(
      () => verifyConcurrencyFlag(parseArgs(["find"]).flags, { PIR_VERIFY_CONCURRENCY: bad }),
      /invalid --verify-concurrency/,
    );
  }
  // A valueless flag is a parse-level boolean; it must not silently mean 1.
  assert.throws(
    () => verifyConcurrencyFlag(new Map([["--verify-concurrency", true]]), {}),
    /a value is required/,
  );
});

// --- ADR 0029 Part I: --resume <id|latest> and --resume-force ---

test("parseArgs reads --resume as a value flag, in both forms, and --resume-force as boolean", () => {
  const spaced = parseArgs(["find", "--resume", "latest", "--resume-force", "--max-rounds", "18"]);
  assert.equal(spaced.flags.get("--resume"), "latest");
  assert.equal(spaced.flags.get("--resume-force"), true);
  assert.equal(spaced.flags.get("--max-rounds"), "18");
  const equals = parseArgs(["find", "--resume=abc123"]);
  assert.equal(equals.flags.get("--resume"), "abc123");
  // A value flag with nothing after it is a usage error, never a resume of nothing.
  assert.throws(() => parseArgs(["find", "--resume"]), /missing value for --resume/);
});

test("resumeFlag: what a resumed run cannot take is refused before the supervisor is asked", async () => {
  const { resumeFlag } = await import("../../dist/cli/executor.js");
  const { UsageError } = await import("../../dist/cli/executor.js");
  const flags = (argv) => parseArgs(argv).flags;
  assert.equal(resumeFlag(flags(["find"])), undefined, "no --resume, nothing to continue");
  assert.deepEqual(resumeFlag(flags(["find", "--resume", "abc"])), { selector: "abc", force: false });
  assert.deepEqual(resumeFlag(flags(["find", "--resume=latest", "--resume-force"])), { selector: "latest", force: true });
  const usage = (argv, pattern) => assert.throws(() => resumeFlag(flags(argv)), (error) => error instanceof UsageError && pattern.test(error.message));
  usage(["find", "--resume-force"], /--resume-force says a run may be continued although its heartbeat looks live; it needs --resume/);
  usage(["find", "--resume", "  "], /invalid --resume: a run id or `latest` is required/);
  usage(["find", "--resume", "abc", "--angles", "security"], /--resume continues a run with the options it started with, and --angles and --slices are among them — remove them/);
  usage(["find", "--resume", "abc", "--slices", "off"], /--angles and --slices are among them — remove them/);
});
