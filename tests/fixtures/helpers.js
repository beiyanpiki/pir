import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * Create a temporary git repository with an initial commit. Returns helpers
 * for adding files and commits so tests can build fixture histories.
 */
export function createTempGitRepo(prefix = "pir-test-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@pir.local"]);
  git(dir, ["config", "user.name", "pir test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "init"]);

  return {
    dir,
    write(filePath, content) {
      const abs = path.join(dir, filePath);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    },
    commit(message = "commit", files = null) {
      if (files === null) git(dir, ["add", "-A"]);
      else if (files.length > 0) git(dir, ["add", "--", ...files]);
      git(dir, ["commit", "-q", "--allow-empty", "-m", message]);
      return git(dir, ["rev-parse", "HEAD"]).trim();
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

/**
 * Read the whole diff through get_change (overview, every hunk request it lists, and continuations) so a scripted reviewer leaves no unread hunk — and no coverage pass — behind.
 *
 * get_change's results name their own follow-ups — a file entry offers `get_change: {path}`, a hunk entry offers the page that reads its raw lines, and a truncated page offers a `continuation` — so this follows every request until none is left, each executed once. ADR 0025: a reviewer that signals completion over an unread diff now gets a coverage pass whose finish_round refuses a session that has not read the delivered regions, which is a failure for a fixture that was never meant to exercise it.
 */
export async function readWholeDiff(tool) {
  /** The JSON requests one get_change result carries; a literal `null` closes a chain and requests nothing. */
  const requests = (text) => text.split("\n").flatMap((line) => {
    const direct = /^(?:get_change|nextHunk|continuation): (.+)$/.exec(line);
    const paged = /^truncated: (?:true|false); continuation: (.+)$/.exec(line);
    const payload = direct?.[1] ?? paged?.[1];
    return payload && payload !== "null" ? [JSON.parse(payload)] : [];
  });
  const executed = new Set();
  let pending = [{}];
  while (pending.length > 0) {
    const batch = pending;
    pending = [];
    for (const args of batch) {
      const key = JSON.stringify(args);
      if (executed.has(key)) continue;
      executed.add(key);
      for (const request of requests((await tool("get_change").execute(args)).text)) pending.push(request);
    }
  }
}

/**
 * Submit a verifier verdict the way the evidence gate requires (Q3): one
 * pinned head read of `path`, then a rationale citing it. Scripted verifier
 * sessions in the integration suites must model this contract — a bare
 * submit_verdict is rejected as evidence-free.
 *
 * Rejection grounds are part of that contract too: a change-mode rejection must name
 * its ground, so the helper supplies the default a compliant session would use
 * unless the caller states one explicitly.
 */
export async function submitVerdictWithEvidence(tool, verdict, path = "src/pay.ts") {
  await tool("read_code").execute({ path });
  return tool("submit_verdict").execute({
    ...verdict,
    ...(verdict.verdict === "rejected" && verdict.rejectionGround === undefined ? { rejectionGround: "contradicted-by-code" } : {}),
    rationale: `${verdict.rationale} Evidence: read ${path}:1.`,
  });
}
