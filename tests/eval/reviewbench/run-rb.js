#!/usr/bin/env node
/**
 * Opt-in ReviewBench task runner: materialize vendored test-set tasks from
 * the frozen mirrors, run pir on each checkout, normalize the findings into
 * judging-input files under tests/eval/rb-out/<round>/, and emit the
 * deterministic advisory prefilter. Importing this module never starts a
 * review; without PIR_EVAL=1 it exits successfully with no network, model,
 * or database access (same contract as tests/eval/run-eval.js).
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { snapshotConfig } from "../run-eval.js";
import { normalizeTask, normalizeFilePath } from "./normalize.js";
import { prefilterTask, renderPrefilterMd, summarizeRound } from "./prefilter.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RB_DIR = fileURLToPath(new URL("./", import.meta.url));
const RB_OUT_ROOT = path.join(ROOT, "tests/eval/rb-out");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const gitEnv = (env = process.env, extra = {}) => ({
  ...env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_TERMINAL_PROMPT: "0",
  ...extra,
});
// Every git call is bounded: local ops finish far below this, and partial
// clone checkouts may lazily fetch blobs over the network — a hung fetch
// must not block the whole run.
const DEFAULT_GIT_TIMEOUT_MS = 600_000;

const git = (cwd, args, { env = process.env, timeoutMs } = {}) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: gitEnv(env),
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
  });

export const MIRROR_ORG = "review-bench";

/** Task key matching the vendored golden filename stem: <owner>_<repo>_<pr>-<head8>. */
export function prKey(entry) {
  return `${entry.repo.replace("https://github.com/", "").replace("/", "_")}_${entry.pr_number}-${entry.head.slice(0, 8)}`;
}

/** Frozen mirror remote for a task: https://github.com/review-bench/<owner>_<repo>.git */
export function mirrorUrl(entry, mirrorOrg = MIRROR_ORG) {
  return `https://github.com/${mirrorOrg}/${entry.nwo.replace("/", "_")}.git`;
}

function validateEntry(entry, index) {
  const where = `manifest entry ${index}`;
  if (typeof entry.repo !== "string" || !entry.repo.startsWith("https://github.com/")) throw new Error(`${where}: repo must be an upstream github URL`);
  if (!Number.isInteger(entry.pr_number) || entry.pr_number < 1) throw new Error(`${where}: pr_number must be a positive integer`);
  for (const field of ["base", "head"]) {
    if (!/^[0-9a-f]{40}$/.test(String(entry[field] ?? ""))) throw new Error(`${where}: ${field} must be a 40-char hex sha`);
  }
  if (typeof entry.nwo !== "string" || !/^[^\s/]+\/[^\s/]+$/.test(entry.nwo)) throw new Error(`${where}: nwo must be owner/repo`);
}

/**
 * Load and validate the vendored task manifest. Every task must have its
 * golden file alongside the manifest (fixtures stay in sync by construction;
 * drift fails loudly instead of skewing rounds).
 */
export function loadManifest(manifestPath) {
  const tasks = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error(`manifest must be a non-empty array: ${manifestPath}`);
  const goldenDir = path.join(path.dirname(manifestPath), "golden");
  const keys = new Set();
  tasks.forEach((entry, index) => {
    validateEntry(entry, index);
    const key = prKey(entry);
    if (keys.has(key)) throw new Error(`duplicate task ${key} in manifest`);
    keys.add(key);
    if (!existsSync(path.join(goldenDir, `${key}.json`))) throw new Error(`golden file missing for ${key}: expected ${goldenDir}/${key}.json`);
  });
  return tasks;
}

export function parseOptions(argv = [], env = process.env) {
  const values = {
    repeats: env.PIR_EVAL_REPEATS ?? "1",
    baselineCli: env.PIR_EVAL_BASELINE_CLI,
    candidateCli: env.PIR_EVAL_CANDIDATE_CLI ?? path.join(ROOT, "dist/cli/cli.js"),
    model: env.PIR_MODEL,
    maxRounds: env.PIR_EVAL_MAX_ROUNDS ?? "2",
    maxTokens: env.PIR_EVAL_MAX_TOKENS ?? "400000",
    maxFindings: env.PIR_EVAL_MAX_FINDINGS ?? "unlimited",
    taskTimeoutMs: env.PIR_EVAL_TASK_TIMEOUT_MS ?? "1800000",
    fetchTimeoutMs: env.PIR_EVAL_RB_FETCH_TIMEOUT_MS ?? "900000",
    round: env.PIR_EVAL_RB_ROUND,
    limit: env.PIR_EVAL_RB_LIMIT,
    only: env.PIR_EVAL_RB_ONLY ? env.PIR_EVAL_RB_ONLY.split(",").map((s) => s.trim()).filter(Boolean) : [],
    manifest: env.PIR_EVAL_RB_MANIFEST ?? path.join(RB_DIR, "fixtures/test-set.json"),
    taskConcurrency: env.PIR_EVAL_TASK_CONCURRENCY ?? "1",
    resume: false,
    json: env.PIR_EVAL_JSON === "1",
  };
  const flags = {
    "--repeats": "repeats", "--baseline-cli": "baselineCli", "--candidate-cli": "candidateCli", "--model": "model",
    "--max-rounds": "maxRounds", "--max-tokens": "maxTokens", "--max-findings": "maxFindings",
    "--task-timeout": "taskTimeoutMs", "--fetch-timeout": "fetchTimeoutMs", "--round": "round",
    "--limit": "limit", "--manifest": "manifest",
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") { values.json = true; continue; }
    if (argv[i] === "--help") { values.help = true; continue; }
    if (argv[i] === "--resume") { values.resume = true; continue; }
    if (argv[i] === "--only") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`invalid option or missing value: ${argv[i]}`);
      values.only.push(argv[++i]);
      continue;
    }
    const key = flags[argv[i]];
    if (!key || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`invalid option or missing value: ${argv[i]}`);
    values[key] = argv[++i];
  }
  for (const key of ["repeats", "maxRounds", "taskTimeoutMs", "fetchTimeoutMs", "taskConcurrency"]) {
    if (!/^\d+$/.test(String(values[key])) || !Number.isSafeInteger(Number(values[key])) || Number(values[key]) < 1) {
      throw new Error(`${key} must be a positive integer`);
    }
    values[key] = Number(values[key]);
  }
  // "unlimited" omits --max-tokens entirely: the CLI only accepts a positive
  // integer, and pir runs unbounded by default (rounds still cap).
  if (String(values.maxTokens).toLowerCase() === "unlimited") {
    values.maxTokens = "unlimited";
  } else {
    if (!/^\d+$/.test(String(values.maxTokens)) || !Number.isSafeInteger(Number(values.maxTokens)) || Number(values.maxTokens) < 1) {
      throw new Error('maxTokens must be a positive integer or "unlimited"');
    }
    values.maxTokens = Number(values.maxTokens);
  }
  // "unlimited" by default: 14 of the 25 vendored tasks carry more than 10
  // tp golden findings (max 36), so the scenario runner's 10-cap would
  // structurally cap recall — measuring the cap, not the engine.
  if (String(values.maxFindings).toLowerCase() === "unlimited") {
    values.maxFindings = "unlimited";
  } else {
    if (!/^\d+$/.test(String(values.maxFindings)) || !Number.isSafeInteger(Number(values.maxFindings)) || Number(values.maxFindings) < 1) {
      throw new Error('maxFindings must be a positive integer or "unlimited"');
    }
    values.maxFindings = Number(values.maxFindings);
  }
  if (values.limit !== undefined) {
    if (!/^\d+$/.test(String(values.limit)) || Number(values.limit) < 1) throw new Error("limit must be a positive integer");
    values.limit = Number(values.limit);
  }
  for (const key of ["baselineCli", "candidateCli", "manifest"]) if (values[key]) values[key] = path.resolve(values[key]);
  return values;
}

/**
 * Per-repo object cache: git init once, remotes idempotent. `remotes`
 * overrides the URLs (tests point them at local fixture repos).
 */
export function ensureRepoCache(entry, cacheRoot, { remotes } = {}) {
  const name = entry.nwo.replace("/", "_");
  const repoDir = path.join(cacheRoot, "repos", name);
  if (!existsSync(path.join(repoDir, ".git"))) {
    if (existsSync(repoDir)) throw new Error(`cache path exists and is not a git repo: ${repoDir}`);
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-q", "-b", "main"]);
  }
  const urls = { origin: remotes?.origin ?? mirrorUrl(entry), upstream: remotes?.upstream ?? `${entry.repo}.git` };
  for (const [remote, url] of Object.entries(urls)) {
    try {
      git(repoDir, ["remote", "add", remote, url]);
    } catch {
      git(repoDir, ["remote", "set-url", remote, url]);
    }
  }
  return { repoDir, name };
}

function missingShas(repoDir, shas) {
  return shas.filter((sha) => {
    try {
      git(repoDir, ["cat-file", "-e", `${sha}^{commit}`]);
      return false;
    } catch {
      return true;
    }
  });
}

function fetchRefspec(repoDir, remote, refspecs, timeoutMs) {
  git(repoDir, ["fetch", "--filter=blob:none", remote, ...refspecs], { timeoutMs });
}

/**
 * Fetch base+head only when a SHA is missing, preferring the frozen mirror
 * and falling back to upstream (exact SHAs first, then the PR head ref, the
 * same ladder scripts/extraction in upstream ReviewBench uses).
 */
export function ensureFetched(repoDir, { base, head, pr_number: prNumber }, { timeoutMs = 900000 } = {}) {
  if (missingShas(repoDir, [base, head]).length === 0) return { fetched: false, remote: null };
  try {
    fetchRefspec(repoDir, "origin", [base, head], timeoutMs);
    return { fetched: true, remote: "origin" };
  } catch {
    // mirror flake or missing: upstream by exact SHA, then by PR head ref.
    try {
      fetchRefspec(repoDir, "upstream", [base, head], timeoutMs);
      return { fetched: true, remote: "upstream" };
    } catch {
      fetchRefspec(repoDir, "upstream", [`pull/${prNumber}/head`], timeoutMs);
      const still = missingShas(repoDir, [base, head]);
      if (still.length > 0) throw new Error(`SHAs not reachable on mirror or upstream: ${still.join(", ")}`);
      return { fetched: true, remote: `upstream pull/${prNumber}/head` };
    }
  }
}

/** Detached per-task checkout of head, isolated via git worktree. */
export function materializeTask(repoDir, head, workDir, { timeoutMs } = {}) {
  if (existsSync(workDir)) {
    rmSync(workDir, { recursive: true, force: true });
    git(repoDir, ["worktree", "prune"]);
  }
  // Checkouts on blob:none partial clones lazily fetch blobs over the
  // network, so the fetch timeout applies here too.
  git(repoDir, ["worktree", "add", "--detach", workDir, head], { timeoutMs });
  return workDir;
}

export function releaseTask(repoDir, workDir) {
  try {
    git(repoDir, ["worktree", "remove", "--force", workDir]);
  } catch {
    rmSync(workDir, { recursive: true, force: true });
    git(repoDir, ["worktree", "prune"]);
  }
}

/** Async pir run: spawn (not spawnSync) so task-concurrency workers actually
 * overlap — spawnSync blocks the whole event loop and would serialize every
 * worker behind the first run. Same exit/error semantics as before. */

/**
 * Mirror a completed run's records (review_runs, findings with freshly
 * allocated display ids, finding_evidence) into the shared local state DB
 * (PIR_EVAL_STATE_ROOT — the root the web explorer reads), so benchmark runs
 * are browsable without weakening per-task memory isolation: the run's own
 * memory DB stayed cold and private, this is a write-only record copy.
 * Best-effort by design: a mirror failure warns and never fails the run.
 */
async function mirrorRunToState(runDir, runId, env) {
  const stateRoot = env.PIR_EVAL_STATE_ROOT;
  const scratchDb = path.join(runDir, "state/memory.sqlite");
  if (!stateRoot || !runId || !existsSync(scratchDb)) return false;
  try {
    const { SqliteStore } = await import(pathToFileURL(path.join(ROOT, "dist/memory/sqlite-store.js")).href);
    const src = SqliteStore.open(scratchDb);
    try {
      const project = src.get("SELECT id FROM projects LIMIT 1");
      if (!project) return false;
      const dstPath = path.join(stateRoot, project.id, "memory.sqlite");
      mkdirSync(path.dirname(dstPath), { recursive: true });
      const dst = SqliteStore.open(dstPath);
      try {
        const insertRow = (table, row) => {
          const cols = Object.keys(row);
          dst.run(`INSERT OR IGNORE INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map((c) => row[c]));
        };
        const proj = src.get("SELECT * FROM projects WHERE id = ?", project.id);
        if (proj) insertRow("projects", proj);
        const run = src.get("SELECT * FROM review_runs WHERE id = ?", runId);
        if (!run) return false;
        insertRow("review_runs", run);
        const findings = src.all("SELECT * FROM findings WHERE run_id = ? ORDER BY created_at, rowid", runId);
        for (const finding of findings) {
          const n = dst.get("SELECT COUNT(*) AS n FROM findings WHERE project_id = ?", project.id);
          // Same allocation rule as the store's nextDisplayId(): F-<count+1>.
          insertRow("findings", { ...finding, display_id: `F-${(n?.n ?? 0) + 1}` });
          for (const ev of src.all("SELECT * FROM finding_evidence WHERE finding_id = ?", finding.id)) insertRow("finding_evidence", ev);
        }
        // Transcripts live next to the run's private DB (runTranscriptDir);
        // copy them into the shared root so the web explorer can render the
        // sessions. Also mirrored from disk for runs completed before this
        // step existed, via sync-transcripts.js.
        const srcTranscripts = path.join(path.dirname(scratchDb), "transcripts", runId);
        const dstTranscripts = path.join(stateRoot, project.id, "transcripts", runId);
        if (existsSync(srcTranscripts) && !existsSync(dstTranscripts)) {
          cpSync(srcTranscripts, dstTranscripts, { recursive: true });
        }
        return true;
      } finally {
        dst.close();
      }
    } finally {
      src.close();
    }
  } catch (error) {
    console.error(`WARN mirror-to-state failed for run ${runId}: ${String(error.message ?? error)}`);
    return false;
  }
}

function runPir(cli, checkout, entry, options, runDir, env) {
  const args = ["find", "--base", entry.base, "--head", entry.head, "--model", options.model,
    "--max-rounds", String(options.maxRounds),
    // "unlimited" is passed explicitly so a run's limits are on its command line: find has
    // had no default token ceiling since the 2026-12-07 ADR 0006 amendment, but a
    // baseline CLI built before it would silently cap a run when the flag is absent.
    ...(options.maxTokens === "unlimited" ? ["--max-tokens", "unlimited"] : ["--max-tokens", String(options.maxTokens)]),
    "--max-findings", String(options.maxFindings), "--json", "--quiet", "--local", "--cwd", checkout];
  mkdirSync(path.join(runDir, "home"), { recursive: true });
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const stderrTail = (text) => String(text ?? "").trim().split("\n").slice(-12).join("\n");
    const child = spawn(process.execPath, [cli, ...args], { cwd: checkout,
      env: gitEnv(env, {
        HOME: path.join(runDir, "home"),
        XDG_STATE_HOME: path.join(runDir, "state"), XDG_CACHE_HOME: path.join(runDir, "cache"),
        XDG_CONFIG_HOME: path.join(runDir, "xdg-config"),
        // PIR_EVAL_STATE_ROOT points transcripts/manifests at the shared local
        // state root when set (web-explorer visibility); default stays the
        // per-run scratch. Memory stays per-run either way.
        PIR_STATE_ROOT: env.PIR_EVAL_STATE_ROOT ?? path.join(runDir, "state"),
        // Cold memory per task, deliberately: the benchmark measures the
        // review engine, not accumulated decisions, and stays reproducible.
        PIR_MEMORY_DB: path.join(runDir, "state/memory.sqlite"), PIR_CONFIG_DIR: path.join(runDir, "config"),
        PI_CODING_AGENT_DIR: path.join(runDir, "agent"), PIR_NO_WIZARD: "1",
        PIR_TRANSCRIPTS: env.PIR_EVAL_TRANSCRIPTS ?? "0",
        PIR_MODE: "local", PIR_MODEL: options.model,
      }), stdio: ["ignore", "pipe", "pipe"] });
    // Same 32 MB cap per stream as the previous spawnSync maxBuffer.
    const MAX_BUFFER = 32 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { if (stdout.length < MAX_BUFFER) stdout += chunk; });
    child.stderr.on("data", (chunk) => { if (stderr.length < MAX_BUFFER) stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), options.taskTimeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      const wrapped = new Error(`${err.message}\nstderr tail:\n${stderrTail(stderr)}`);
      wrapped.stderrText = stderr;
      reject(wrapped);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      const wallTimeMs = Math.round(performance.now() - start);
      if (status === null && signal) {
        const wrapped = new Error(`CLI exited ${status}, signal ${signal} (task timeout ${options.taskTimeoutMs}ms)\nstdout tail:\n${stderrTail(stdout)}\nstderr tail:\n${stderrTail(stderr)}`);
        wrapped.stderrText = stderr;
        reject(wrapped);
        return;
      }
      if (status !== 0 && status !== 1) {
        const wrapped = new Error(`CLI exited ${status}, signal ${signal ?? "none"}\nstdout tail:\n${stderrTail(stdout)}\nstderr tail:\n${stderrTail(stderr)}`);
        wrapped.stderrText = stderr;
        reject(wrapped);
        return;
      }
      let envelope;
      try {
        envelope = JSON.parse(stdout);
      } catch (error) {
        const wrapped = new Error(`CLI stdout is not JSON: ${error.message}\nstdout tail:\n${stderrTail(stdout)}`);
        wrapped.stderrText = stderr;
        reject(wrapped);
        return;
      }
      if (!envelope?.data || !Array.isArray(envelope.data.findings)) {
        reject(new Error("CLI returned no data.findings array"));
        return;
      }
      resolve({ data: envelope.data, wallTimeMs, exitCode: status, stderr });
    });
  });
}

function loadGolden(manifestPath, key) {
  const goldenPath = path.join(path.dirname(manifestPath), "golden", `${key}.json`);
  return JSON.parse(readFileSync(goldenPath, "utf8"));
}

/**
 * Golden recall targets for the prefilter: tp-labeled findings only, the
 * same population the judge scores recall against (fp-labeled golden rows
 * are deliberate reviewer over-reports, not targets).
 */
export function goldenRecallTargets(golden) {
  return golden.findings
    .filter((f) => f.tp_fp === "tp")
    .map((f) => ({ file: f.file, start_line: f.start_line, end_line: f.end_line, message: f.message }));
}

/**
 * Prefilter pir population: reported findings with a usable first anchor —
 * exactly the rows normalizeTask forwards to the judge. The two populations
 * stay identical by construction, not by relying on upstream validation.
 */
export function prefilterPirFindings(findings) {
  return findings
    .filter((f) => {
      const anchor = Array.isArray(f?.anchors) ? f.anchors[0] : null;
      if (anchor == null || (f?.status !== "confirmed" && f?.status !== "uncertain")) return false;
      return normalizeFilePath(anchor.path) !== "" && Number.isInteger(anchor.startLine) && anchor.startLine >= 1;
    })
    .map((f) => ({ message: `${f.title} — ${f.claim} Trigger: ${f.trigger}`, paths: (f.anchors ?? []).map((a) => a.path),
      start_line: f.anchors[0].startLine, end_line: f.anchors[0].endLine ?? f.anchors[0].startLine }));
}

/**
 * Rebuild a reused run's prefilter input from its on-disk artifact so the
 * aggregated PREFILTER.md matches the never-interrupted round. Artifact rows
 * written before the `paths` field existed carry only the first anchor, the
 * one lossy case this fallback keeps working.
 */
export function prefilterInputFromArtifactRows(rows) {
  return rows.map((f) => ({
    message: f.message,
    paths: Array.isArray(f.paths) && f.paths.length > 0 ? f.paths : [f.file],
    start_line: f.start_line,
    end_line: f.end_line,
  }));
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseOptions(argv, env);
  if (options.help) {
    console.log("PIR_EVAL=1 node tests/eval/reviewbench/run-rb.js [--round name] [--limit N] [--only <pr_key>]... [--baseline-cli dist/cli/cli.js] [--candidate-cli dist/cli/cli.js] [--model provider/model] [--max-rounds N] [--max-tokens N|unlimited] [--max-findings N] [--task-timeout N] [--repeats N] [--manifest fixtures/test-set.json] [--json] [--resume]\n--resume continues an interrupted round: completed artifacts are reused as-is, only missing ones re-run.\nEnv: PIR_EVAL_TASK_CONCURRENCY=N runs tasks through an N-worker pool (default 1 = serial);\n--max-tokens unlimited (or PIR_EVAL_MAX_TOKENS=unlimited) omits the token budget entirely.\nSee tests/eval/reviewbench/README.md for the protocol, cache, and output layout.");
    return 0;
  }
  if (env.PIR_EVAL !== "1") {
    console.log(options.json ? JSON.stringify({ skipped: true, reason: "PIR_EVAL=1 required" }) : "skipped: set PIR_EVAL=1 to allow model evaluation");
    return 0;
  }
  const variants = [options.baselineCli && { name: "baseline", cli: options.baselineCli }, { name: "candidate", cli: options.candidateCli }].filter(Boolean);
  for (const variant of variants) {
    if (!existsSync(variant.cli) || !statSync(variant.cli).isFile()) throw new Error(`CLI is not a file: ${variant.cli}`);
    variant.sha256 = sha256(readFileSync(variant.cli));
  }
  const tasks = loadManifest(options.manifest);
  let selected = tasks;
  if (options.only.length > 0) {
    const wanted = new Set(options.only);
    selected = tasks.filter((entry) => wanted.has(prKey(entry)));
    const found = new Set(selected.map(prKey));
    const unknown = [...wanted].filter((key) => !found.has(key));
    if (unknown.length > 0) throw new Error(`--only keys not in manifest: ${unknown.join(", ")}`);
  }
  if (options.limit !== undefined) selected = selected.slice(0, options.limit);

  const cacheRoot = path.join(RB_DIR, ".cache");
  // Ephemeral, per-invocation scratch roots (credentials get copied into
  // both): OS temp dirs removed in finally, matching the scenario runner's
  // throwaway snapshots — an interrupted run never leaves credential copies
  // under the repo tree.
  const configRoot = mkdtempSync(path.join(tmpdir(), "pir-rb-config-"));
  // Persistent (gitignored) per-run scratch: memory DBs and stderr logs stay
  // on disk after the run instead of vanishing in /tmp. Credentials never
  // land here — configRoot stays ephemeral.
  const runRoot = path.join(RB_DIR, ".cache", "runs", options.round ?? `${new Date().toISOString().slice(0, 10)}-rb`);
  mkdirSync(runRoot, { recursive: true });
  try {
    const config = snapshotConfig(configRoot, env);
    options.model ??= config.model;
    if (!options.model) throw new Error("set --model or PIR_MODEL, or configure a default pi model");
    const { claimSimilarity } = await import(pathToFileURL(path.join(ROOT, "dist/findings/identity.js")).href);

    const roundName = options.round ?? `${new Date().toISOString().slice(0, 10)}-rb`;
    const roundDir = path.join(RB_OUT_ROOT, roundName);
    // --resume: an interrupted round's artifacts are the record — judging
    // inputs on disk are exactly what the judge consumes, so completed runs
    // are reused as-is and only missing artifacts re-run. Without the flag
    // an existing directory stays a hard error (a fresh round must never
    // silently mix with an old one).
    let prevRuns = new Map();
    let startedAt = new Date().toISOString();
    if (existsSync(roundDir)) {
      if (!options.resume) throw new Error(`round directory already exists: ${roundDir} (pick a fresh --round name, remove it, or pass --resume to continue it)`);
      const summaryPath = path.join(roundDir, "summary.json");
      const prev = existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, "utf8")) : null;
      if (prev?.startedAt) startedAt = prev.startedAt;
      for (const task of prev?.tasks ?? []) {
        for (const row of task.runs ?? []) prevRuns.set(`${task.prKey}|${row.variant}|${row.repeat}`, row);
      }
      console.error(`resuming ${roundName}: ${prevRuns.size} recorded runs, completed artifacts are reused as-is`);
    }
    mkdirSync(roundDir, { recursive: true });

    const summary = { schemaVersion: 1, round: roundName, startedAt, resumedAt: options.resume ? new Date().toISOString() : undefined,
      node: process.version,
      model: options.model, config, limits: { maxRounds: options.maxRounds, maxTokens: options.maxTokens,
        maxFindings: options.maxFindings, taskTimeoutMs: options.taskTimeoutMs, fetchTimeoutMs: options.fetchTimeoutMs,
        taskConcurrency: options.taskConcurrency },
      repeats: options.repeats, variants, tasks: [] };
    const prefilterAcc = new Map(); // `${variant}-run${repeat}` -> { taskResults }
    const flushRoundArtifacts = () => {
      summary.roundSummary = Object.fromEntries([...prefilterAcc.entries()].map(([runLabel, taskResults]) => {
        writeFileSync(path.join(roundDir, `${runLabel}.PREFILTER.md`), renderPrefilterMd({ round: roundName, variant: runLabel, taskResults }));
        return [runLabel, summarizeRound(taskResults)];
      }));
      // finishedAt stays absent while the round is running — a summary.json
      // without it came from an interrupted (partial) round.
      writeFileSync(path.join(roundDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    };
    const runDirs = [];
    for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
      for (const variant of variants) runDirs.push(`${variant.name}-run${repeat}`);
    }
    let anyError = false;

    // One task = materialize once, then its repeats × variants runs, then
    // release the worktree. Tasks are independent (per-task run dirs, cold
    // memory, detached worktrees), so an opt-in worker pool runs up to
    // taskConcurrency of them at once (PIR_EVAL_TASK_CONCURRENCY, default
    // 1 = today's serial behavior). Shared accumulators (summary.tasks,
    // prefilterAcc, anyError) are only touched in synchronous blocks between
    // awaits, and summary.tasks is kept in manifest order for stable output.
    const runTask = async ([index, entry]) => {
      const key = prKey(entry);
      const taskRow = { prKey: key, repo: entry.repo, prNumber: entry.pr_number, language: entry.language ?? null,
        repoSizeKb: entry.repo_size_kb ?? null, linesAdded: entry.lines_added ?? null, linesRemoved: entry.lines_removed ?? null,
        runs: [] };
      // Resume: reuse a run iff its judging-input artifact is on disk (only
      // successful runs write artifacts — error rows never do), so reuse and
      // re-run decide per run, not per task.
      const allRunLabels = [];
      for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
        for (const variant of variants) allRunLabels.push({ runLabel: `${variant.name}-run${repeat}`, variant, repeat });
      }
      const isReused = (label) => options.resume && existsSync(path.join(roundDir, label, `${key}.json`));
      // Rebuild a reused run's prefilter entry from its artifact, so the
      // aggregated PREFILTER.md stays complete across resumptions.
      const reuseRun = (runLabel, variant, repeat) => {
        const prevRow = prevRuns.get(`${key}|${variant.name}|${repeat}`);
        taskRow.runs.push({ ...(prevRow ?? { variant: variant.name, repeat, status: "ok" }), reused: true });
        const goldenFindings = goldenRecallTargets(loadGolden(options.manifest, key));
        const artifactRows = JSON.parse(readFileSync(path.join(roundDir, runLabel, `${key}.json`), "utf8")).findings;
        const pirFindings = prefilterInputFromArtifactRows(artifactRows);
        const prefilterResult = prefilterTask({ goldenFindings, pirFindings, similarity: claimSimilarity });
        if (!prefilterAcc.has(runLabel)) prefilterAcc.set(runLabel, []);
        prefilterAcc.get(runLabel).push({ prKey: key, goldenFindings, pirFindings, result: prefilterResult });
        console.error(`REUSED ${runLabel} ${key}`);
      };
      if (allRunLabels.every(({ runLabel }) => isReused(runLabel))) {
        for (const { runLabel, variant, repeat } of allRunLabels) reuseRun(runLabel, variant, repeat);
        summary.tasks.push(taskRow);
        flushRoundArtifacts();
        return;
      }
      let repoDir = null;
      let checkout = null;
      let materializationError = null;
      try {
        const cache = ensureRepoCache(entry, cacheRoot);
        repoDir = cache.repoDir;
        const fetchInfo = ensureFetched(repoDir, entry, { timeoutMs: options.fetchTimeoutMs });
        if (fetchInfo.fetched) console.error(`fetched ${key} via ${fetchInfo.remote}`);
        // Worktrees live under this invocation's run root, never a shared
      // cache path: concurrent rounds touching the same task would
      // otherwise delete each other's checkouts (materializeTask reclaims
      // an existing path).
      checkout = materializeTask(repoDir, entry.head, path.join(runRoot, "work", key), { timeoutMs: options.fetchTimeoutMs });
      } catch (error) {
        materializationError = String(error.message ?? error);
        console.error(`ERROR materialize ${key}: ${materializationError}`);
      }
      for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
        const order = (repeat + index) % 2 === 0 ? [...variants].reverse() : variants;
        for (const variant of order) {
          const runLabel = `${variant.name}-run${repeat}`;
          if (isReused(runLabel)) {
            reuseRun(runLabel, variant, repeat);
            continue;
          }
          if (materializationError) {
            taskRow.runs.push({ variant: variant.name, repeat, status: "error", error: `materialization: ${materializationError}` });
            anyError = true;
            continue;
          }
          const runDir = path.join(runRoot, runLabel, key);
          if (existsSync(runDir)) rmSync(runDir, { recursive: true, force: true });
          mkdirSync(runDir, { recursive: true });
          // Same forced-local snapshot the scenario runner gives its runs:
          // without agent credentials pir cannot authenticate the model.
          for (const dir of ["agent", "config"]) cpSync(path.join(configRoot, dir), path.join(runDir, dir), { recursive: true });
          const logFile = path.join(RB_DIR, ".cache", "logs", roundName, runLabel, `${key}.log`);
          try {
            const result = await runPir(variant.cli, checkout, entry, options, runDir, env);
            mkdirSync(path.dirname(logFile), { recursive: true });
            writeFileSync(logFile, result.stderr ?? "");
            const { reported, confirmedOnly, dropped } = normalizeTask({ manifestEntry: entry, outcome: result });
            const reportedDir = path.join(roundDir, runLabel);
            const confirmedDir = path.join(roundDir, `${runLabel}-confirmed-only`);
            mkdirSync(reportedDir, { recursive: true });
            mkdirSync(confirmedDir, { recursive: true });
            writeFileSync(path.join(reportedDir, `${key}.json`), `${JSON.stringify(reported, null, 2)}\n`);
            writeFileSync(path.join(confirmedDir, `${key}.json`), `${JSON.stringify(confirmedOnly, null, 2)}\n`);
            const golden = loadGolden(options.manifest, key);
            const goldenFindings = goldenRecallTargets(golden);
          const pirFindings = prefilterPirFindings(result.data.findings);
            const prefilterResult = prefilterTask({ goldenFindings, pirFindings, similarity: claimSimilarity });
            if (!prefilterAcc.has(runLabel)) prefilterAcc.set(runLabel, []);
            prefilterAcc.get(runLabel).push({ prKey: key, goldenFindings, pirFindings, result: prefilterResult });
          const usage = result.data.usage;
          // Truncated reviews (limit hits, pending candidates) still produce
          // valid judging input, but must not look identical to complete
          // runs in the summary — recall from a truncated round is a lower
          // bound, and RESULTS.md rows need to know.
          const truncated = result.data.incomplete === true || (result.data.pendingCandidates ?? 0) > 0;
          taskRow.runs.push({ variant: variant.name, repeat, status: "ok", exitCode: result.exitCode, wallTimeMs: result.wallTimeMs,
            totalTokens: usage?.totalTokens ?? null, reportedFindings: reported.findings.length,
            confirmedFindings: confirmedOnly.findings.length, droppedAnchors: dropped.length,
            truncated, stoppedBecause: result.data.stoppedBecause ?? null,
            pendingCandidates: result.data.pendingCandidates ?? 0,
            dropped: dropped.length > 0 ? dropped : undefined });
          console.error(`OK ${runLabel} ${key}: ${reported.findings.length} reported (${confirmedOnly.findings.length} confirmed)` +
            `${dropped.length > 0 ? ` [WARN dropped ${dropped.length} anchorless reported findings]` : ""}` +
            `${truncated ? ` [WARN truncated: ${result.data.stoppedBecause ?? "pending candidates"}]` : ""} in ${result.wallTimeMs}ms`);
          // Record copy for the web explorer (best-effort, warns on failure).
          const mirrored = await mirrorRunToState(runDir, result.data.run?.id, env);
          if (env.PIR_EVAL_STATE_ROOT && mirrored) console.error(`mirrored ${runLabel} ${key} to the shared state DB`);
          } catch (error) {
            mkdirSync(path.dirname(logFile), { recursive: true });
            writeFileSync(logFile, String(error.stderrText ?? "") || `${String(error.message ?? error)}\n`);
            taskRow.runs.push({ variant: variant.name, repeat, status: "error", error: String(error.message ?? error) });
            anyError = true;
            console.error(`ERROR ${runLabel} ${key}: ${String(error.message ?? error)}`);
          }
        }
      }
      if (checkout) releaseTask(repoDir, checkout);
      summary.tasks.push(taskRow);
      // Flush after every task: a multi-hour round that gets interrupted
      // keeps its aggregates (judging inputs are already on disk per task).
      summary.tasks.sort((a, b) => selected.findIndex((e) => prKey(e) === a.prKey) - selected.findIndex((e) => prKey(e) === b.prKey));
      flushRoundArtifacts();
    };

    let dispatched = 0;
    const worker = async () => {
      while (dispatched < selected.length) {
        await runTask([...selected.entries()][dispatched++]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(options.taskConcurrency, selected.length) }, worker));

  summary.finishedAt = new Date().toISOString();
  flushRoundArtifacts();
  const errors = summary.tasks.flatMap((t) => t.runs.filter((r) => r.status === "error").map((r) => `${t.prKey} ${r.variant}-run${r.repeat}: ${r.error}`));
  console.log(options.json ? JSON.stringify(summary) : JSON.stringify({ round: roundName, roundDir, tasks: summary.tasks.length,
    errorRuns: errors.length, roundSummary: summary.roundSummary, errors: errors.length > 0 ? errors : undefined }, null, 2));
    return anyError ? 1 : 0;
  } finally {
    rmSync(configRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((error) => { console.error(error); process.exitCode = 3; });
}
