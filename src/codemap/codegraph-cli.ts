import { spawn } from "node:child_process";
import type {
  AffectedTests,
  CodeMapProvider,
  CodeSymbol,
  FileSummary,
  FileSymbol,
  FileSymbolMap,
  IndexStatus,
} from "./types.js";

const QUERY_TIMEOUT_MS = 30_000;
/** Exported for the seed lock's staleness math in app/repos.ts. */
export const CODEGRAPH_SYNC_TIMEOUT_MS = 120_000;
// A first-time init is a full index build — far heavier than a sync.
const INIT_TIMEOUT_MS = 300_000;
/** Same as CODEGRAPH_SYNC_TIMEOUT_MS: bounds how long an activation can hold
 *  the per-project seed lock when it has to build the initial index. */
export const CODEGRAPH_INIT_TIMEOUT_MS = INIT_TIMEOUT_MS;
// `codegraph query` ranks by name score and has no file filter, so a search
// narrowed by file has to read past the default 10-row page to find that
// file's definitions of a common name.
const FILE_NARROW_SCAN_LIMIT = 200;

export class CodeMapError extends Error {
  constructor(
    message: string,
    readonly kind: "not_installed" | "not_initialized" | "timeout" | "bad_output" | "failed",
  ) {
    super(message);
    this.name = "CodeMapError";
  }
}

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function execCodegraph(args: string[], options: { stdin?: string; timeoutMs?: number }): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("codegraph", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new CodeMapError(`codegraph ${args[0]} timed out`, "timeout"));
    }, options.timeoutMs ?? QUERY_TIMEOUT_MS);

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === "ENOENT") {
        reject(new CodeMapError("codegraph executable not found", "not_installed"));
      } else {
        reject(new CodeMapError(`codegraph failed to start: ${err.message}`, "failed"));
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    // The child may exit before consuming stdin (e.g. it errors out at
    // startup): an EPIPE here must not surface as an unhandled stream
    // error — the close event and the exit code carry the real outcome.
    child.stdin.on("error", () => {});
    if (options.stdin !== undefined) child.stdin.write(options.stdin);
    child.stdin.end();
  });
}

// Known "no index here" wordings from codegraph 1.6.0: `CodeGraph not
// initialized in …`, `no .codegraph/ index exists in …`, and the quoted
// `Run "codegraph init" …` advice. Matched by shape, not by bare substring —
// an unquoted `codegraph init` also shows up in hard-failure hints (e.g.
// index-corruption suggesting `codegraph init --force`) that a re-init will
// not fix and must stay classified as `failed`.
const NOT_INITIALIZED_RE = /not initialized|no \.codegraph[/-] index exists|run ["']codegraph init["']/i;

function classifyExit(args: string[], result: ExecResult): void {
  if (result.code === 0) return;
  if (NOT_INITIALIZED_RE.test(result.stderr)) {
    throw new CodeMapError("codegraph index not initialized for this project", "not_initialized");
  }
  throw new CodeMapError(`codegraph ${args[0]} exited ${result.code}: ${result.stderr.trim()}`, "failed");
}

async function runJson<T>(args: string[], options: { stdin?: string; timeoutMs?: number } = {}): Promise<T> {
  const result = await execCodegraph(args, options);
  classifyExit(args, result);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new CodeMapError(`codegraph ${args[0]} produced non-JSON output`, "bad_output");
  }
}

// ---- recorded CLI payload shapes ----
// The image pins codegraph 1.6.4 (Dockerfile). The flag surface this adapter
// uses was re-verified against 1.6.4's published CLI — `node [name]` takes
// -p/-f/--offset/--limit/--symbols-only and has no JSON mode, callers/callees/
// impact take `-f/--file <path>` to narrow definitions, `query` has no file
// filter — and the payloads below were recorded from the real 1.6.2 CLI, whose
// envelope is the same: 1.6.4 only adds optional fields (`lines`, `recursive`,
// `changedOnDisk`, impact's `truncated`). This adapter relies on nothing
// beyond the fields named here. 1.6.0 rejects the relation `-f`, so on it a
// file-narrowed query fails with `unknown option` (classified `failed`) while
// un-narrowed queries are unaffected.

interface QueryHit {
  node: {
    kind: string;
    name: string;
    qualifiedName: string;
    filePath: string;
    language?: string;
    startLine: number;
    endLine?: number;
    signature?: string;
  };
  score?: number;
}

interface RelationPayload {
  symbol: string;
  /** Union across every definition the name resolved to; the same rows as `definitions`, without ids. */
  callers?: RelationEntry[];
  callees?: RelationEntry[];
  affected?: RelationEntry[];
  /** Several definitions share the bare name and no file narrowed them. */
  ambiguous?: boolean;
  /** The file filter matched no definition; the rows describe other ones. */
  filteredOut?: boolean;
  /** One entry per definition resolved (≥1.6.2), holding its rows with ids and the edges they were reached through. */
  definitions?: RelationDefinition[];
}

interface RelationEntry {
  /** Node id; present on the per-definition rows only. */
  id?: string;
  name: string;
  kind?: string;
  filePath?: string;
  startLine?: number;
}

interface RelationEdge {
  source: string;
  target: string;
  kind?: string;
  /** 1-based line of the call site. */
  line?: number;
}

interface RelationDefinition {
  callers?: RelationEntry[];
  callees?: RelationEntry[];
  affected?: RelationEntry[];
  edges?: RelationEdge[];
}

interface StatusPayload {
  initialized: boolean;
  version?: string;
  lastIndexed?: string | null;
  fileCount?: number;
  nodeCount?: number;
  edgeCount?: number;
  pendingChanges?: number | Record<string, number>;
}

function toSymbol(entry: RelationEntry): CodeSymbol {
  return {
    name: entry.name,
    qualifiedName: entry.name,
    kind: entry.kind ?? "unknown",
    filePath: entry.filePath ?? "",
    startLine: entry.startLine ?? 0,
  };
}

/**
 * Same match codegraph applies to a relation `--file` (its groupDefinitions):
 * a leading `./` is ignored, then the whole path or any path suffix qualifies.
 */
function fileMatches(filePath: string, file: string): boolean {
  const wanted = file.replace(/^\.\//, "");
  return filePath === wanted || filePath.endsWith(wanted);
}

type RelationKey = "callers" | "callees" | "affected";

/**
 * Rows of one relation walk, each carrying the line of the edge that ties it
 * to the definition the walk started from. Callers — and impact's affected
 * rows — are the `source` of that edge and callees its `target`. `callLine` is
 * the lowest such line, whatever the relationship kind (codegraph counts
 * imports and type references as call sites too): 1.6.2 reports one edge per
 * (source, target, kind) and 1.6.4 one per call site, so a row that references
 * the other on several lines still gets a single first site.
 */
function toRelationSymbols(payload: RelationPayload, direction: RelationKey, limit?: number): CodeSymbol[] {
  // Neither outcome answers "who uses this definition": with several
  // same-named definitions and no file the rows are a union across all of
  // them, and a file that matched no definition leaves the other definitions'
  // rows in place, flagged only by `note`/`filteredOut`. Both come back empty;
  // the caller can pin the definition with a file or a qualified name.
  if (payload.filteredOut === true || payload.ambiguous === true) return [];
  const definitions = payload.definitions ?? [];
  // No per-definition rows (the pre-1.6.2 envelope): ids are absent, so the
  // top-level rows are all there is and no call site can be joined.
  if (definitions.length === 0) {
    const rows = payload[direction] ?? [];
    return (limit === undefined ? rows : rows.slice(0, limit)).map(toSymbol);
  }
  const rows = definitions.flatMap((definition) => definition[direction] ?? []);
  const edges = definitions.flatMap((definition) => definition.edges ?? []);
  const callLineOf = (row: RelationEntry): number | undefined => {
    if (!row.id) return undefined;
    let line: number | undefined;
    for (const edge of edges) {
      if ((direction === "callees" ? edge.target : edge.source) !== row.id) continue;
      if (typeof edge.line === "number" && edge.line > 0 && (line === undefined || edge.line < line)) line = edge.line;
    }
    return line;
  };
  return (limit === undefined ? rows : rows.slice(0, limit)).map((row) => {
    const symbol = toSymbol(row);
    const callLine = callLineOf(row);
    return callLine === undefined ? symbol : { ...symbol, callLine };
  });
}

/** Shared envelope of callers/callees/impact: same JSON shape, same definition narrowing. */
async function runRelation(
  command: "callers" | "callees" | "impact",
  symbol: string,
  repoRoot: string,
  opts: { file?: string },
  extra: string[] = [],
): Promise<RelationPayload> {
  const args = [command, symbol, "-p", repoRoot, ...extra];
  if (opts.file) args.push("-f", opts.file);
  return runJson<RelationPayload>([...args, "-j"]);
}

function pendingCount(pending: number | Record<string, number> | undefined): number {
  if (pending === undefined) return 0;
  if (typeof pending === "number") return pending;
  return Object.values(pending).reduce((a, b) => a + b, 0);
}

/**
 * Opt-in index bootstrap for pir's own server-side state (#64): create an
 * index where none exists. This is the one place pir runs `codegraph init`,
 * and only ever on directories pir owns (registered clones, bundle cache
 * dirs, throwaway review worktrees) — never on a user's checkout, which
 * `createCodeMap` deliberately leaves alone.
 */
export async function codegraphInit(repoRoot: string): Promise<void> {
  const result = await execCodegraph(["init", "-y", repoRoot], { timeoutMs: INIT_TIMEOUT_MS });
  classifyExit(["init"], result);
}

/**
 * Unconditional sync. `status`'s pendingChanges signal is unreliable in the
 * worktree/copy setups pir builds (verified against 1.6.0: it reports zero
 * changes while the index is a commit behind), so index preparation must not
 * gate on it the way `ensureSynced` does.
 */
export async function codegraphSync(repoRoot: string): Promise<void> {
  const result = await execCodegraph(["sync", "-q", repoRoot], { timeoutMs: CODEGRAPH_SYNC_TIMEOUT_MS });
  classifyExit(["sync"], result);
}

// ---- file symbol map: `codegraph node -p <root> -f <path> --symbols-only` ----
//
// `node` prints text — there is no JSON mode (`-j` is rejected, exit 1) — and
// this is its whole grammar (codegraph's handleFileView; identical in 1.6.2 and
// the pinned 1.6.4 apart from the ` · test file` header label, 1.6.4 only):
//
//   **<filePath>**[ · test file] — <N> symbol|symbols, <depSummary>
//   (blank line)
//   **Symbols**
//   - `<name>` (<kind>)[ <signature, runs of whitespace collapsed>] — :<startLine>
//   - … +<K> more                      only when the file has more than 200 nodes
//   (blank line)
//   > Drop `symbolsOnly` (or pass `offset`/`limit`) to read the source, like Read.
//
// A file with no symbols prints `_No indexed symbols in this file._` instead of
// the **Symbols** block. `<depSummary>` is `used by <M> file|files: <up to 8
// paths joined by ", ">[, +<K> more]` or `no other indexed file depends on it`.
// Everything else `node` may print for a file is a lookup outcome, not a map.

/** codegraph decorates `node` output with this when its cwd is another git worktree than the indexed root (the notice's closing advice differs per version). */
const WORKTREE_NOTICE_PREFIX = "⚠ CodeGraph results below come from a different git worktree (";
/** End of a result codegraph cut at its 15,000-character cap; replaces the footer. */
const TRUNCATED_MARKER = "... (output truncated)";
const NO_INDEXED_FILE_RE = /^No indexed file matches ".*"\. Codegraph indexes source files; configs\/docs it doesn't parse won't appear — Read those directly\.$/;
const AMBIGUOUS_FILE_RE = /^".*" matches \d+ indexed files — pass a longer path:$/;
const FILE_HEADER_RE = /^\*\*(.+?)\*\*(?: · test file)? — (\d+) symbols?, (.+)$/;
const NO_DEPENDENTS = "no other indexed file depends on it";
const USED_BY_RE = /^used by \d+ files?: (.*)$/;
const USED_BY_MORE_RE = /, \+\d+ more$/;
const SYMBOLS_HEADING = "**Symbols**";
const NO_INDEXED_SYMBOLS = "_No indexed symbols in this file._";
const SYMBOL_LINE_END_RE = /^(.*) — :(\d+)$/;
const SYMBOL_LINE_BODY_RE = /^- `(.*?)` \((\w+)\)(?: (.*))?$/;
const MORE_SYMBOLS_RE = /^- … \+(\d+) more$/;
const SYMBOLS_FOOTER = "> Drop `symbolsOnly` (or pass `offset`/`limit`) to read the source, like Read.";

function unexpectedFileSymbols(path: string, line: string): CodeMapError {
  const shown = line.length > 200 ? `${line.slice(0, 200)}…` : line;
  return new CodeMapError(`codegraph node produced unexpected output for ${path}: ${shown || "(empty output)"}`, "bad_output");
}

function parseSymbolLine(line: string, path: string): FileSymbol {
  // Right to left: the ` — :<line>` suffix is structural, while the name and
  // the collapsed signature are arbitrary text that may themselves contain
  // `` ` (word) `` or even ` — :12`; the kind is the first `(<word>)` after
  // the name's closing backtick.
  const end = SYMBOL_LINE_END_RE.exec(line);
  const body = end ? SYMBOL_LINE_BODY_RE.exec(end[1] ?? "") : null;
  if (!end || !body) throw unexpectedFileSymbols(path, line);
  return { name: body[1] ?? "", kind: body[2] ?? "", startLine: Number(end[2]) };
}

/**
 * Pure parser for the symbol map `codegraph node --symbols-only` prints for
 * `path`. An unknown file is a valid answer (`indexed: false`); anything that
 * is neither a map nor a recorded lookup outcome — an ambiguous short path, a
 * truncated listing, a header count the listing does not add up to, a line
 * that leaves the grammar — is `bad_output`, so a format change fails loudly
 * instead of yielding a plausible partial map. A file with more than 200 nodes
 * is not partial in that sense: codegraph lists its first 200 and counts the
 * rest, and the count is dropped here.
 */
export function parseFileSymbols(text: string, path: string): FileSymbolMap {
  let lines = text.replace(/\n+$/, "").split("\n");
  // `node` is the only subcommand this adapter uses that decorates stdout:
  // codegraph runs in pir's own cwd, so every review of another checkout
  // (`--cwd`) gets this one-line notice plus a blank line ahead of the
  // payload. The JSON subcommands put nothing but JSON on stdout.
  if (lines[0]?.startsWith(WORKTREE_NOTICE_PREFIX)) lines = lines.slice(2);
  const first = lines[0] ?? "";
  // The listing is cut at a line boundary well before its end for files with
  // long signatures, so what remains is a prefix of the symbol list: not "the
  // symbols this file defines", and misleading to answer partially (later
  // symbols would look absent and their lines unowned).
  if (lines.at(-1) === TRUNCATED_MARKER) {
    throw new CodeMapError(
      `codegraph node output for ${path} was truncated at codegraph's 15,000-character limit: the file's symbol map is too large to read whole`,
      "bad_output",
    );
  }
  if (NO_INDEXED_FILE_RE.test(first)) return { path, indexed: false, symbols: [], usedBy: [] };
  if (AMBIGUOUS_FILE_RE.test(first)) {
    // codegraph lists up to 25 candidates: keep them so the caller can pass a longer path.
    throw new CodeMapError(`codegraph node could not resolve ${path}: ${lines.join("\n")}`, "bad_output");
  }
  const header = FILE_HEADER_RE.exec(first);
  if (!header || lines[1] !== "") throw unexpectedFileSymbols(path, first);
  const depSummary = header[3] ?? "";
  let usedBy: string[] = [];
  if (depSummary !== NO_DEPENDENTS) {
    const used = USED_BY_RE.exec(depSummary);
    if (!used) throw unexpectedFileSymbols(path, first);
    // Only the first 8 dependents are listed; the `+K more` tail is a count, not a path.
    usedBy = (used[1] ?? "").replace(USED_BY_MORE_RE, "").split(", ").filter(Boolean);
  }
  const symbols: FileSymbol[] = [];
  let omitted = 0;
  let i = 2;
  if (lines[i] === SYMBOLS_HEADING) {
    for (i += 1; lines[i] !== undefined && lines[i] !== ""; i++) {
      const line = lines[i] ?? "";
      // The tail closes the listing: the remaining nodes are a count only.
      const more = MORE_SYMBOLS_RE.exec(line);
      if (more) {
        omitted = Number(more[1]);
        i += 1;
        break;
      }
      symbols.push(parseSymbolLine(line, path));
    }
  } else if (lines[i] === NO_INDEXED_SYMBOLS) {
    i += 1;
  } else {
    throw unexpectedFileSymbols(path, lines[i] ?? "");
  }
  // The blank line and the footer must close the map, and nothing may follow.
  if (lines[i] !== "" || lines[i + 1] !== SYMBOLS_FOOTER || lines[i + 2] !== undefined) {
    throw unexpectedFileSymbols(path, lines[i] ?? "");
  }
  // The header count is the one redundancy in the format: listed plus omitted must add up to it, or a line was lost or the grammar changed.
  if (Number(header[2]) !== symbols.length + omitted) throw unexpectedFileSymbols(path, first);
  return { path: header[1] ?? "", indexed: true, symbols, usedBy };
}

/**
 * Adapter over the external `codegraph` CLI. Process-level isolation only:
 * every call spawns the CLI and consumes its `--json` output (or, for the
 * file symbol map, the recorded text grammar above); nothing is imported from
 * the codegraph package.
 */
export class CodeGraphCliAdapter implements CodeMapProvider {
  readonly kind = "codegraph" as const;
  readonly structuralQueries = true;

  constructor(private readonly repoRoot: string) {}

  async status(): Promise<IndexStatus> {
    // codegraph 1.6.0 `status` takes only -j plus a positional path — no -p.
    const payload = await runJson<StatusPayload>(["status", "-j", this.repoRoot]);
    return {
      initialized: payload.initialized === true,
      available: true,
      lastIndexed: payload.lastIndexed ?? null,
      nodeCount: payload.nodeCount ?? 0,
      edgeCount: payload.edgeCount ?? 0,
      fileCount: payload.fileCount ?? 0,
      pendingChanges: pendingCount(payload.pendingChanges),
      version: payload.version,
    };
  }

  async ensureSynced(): Promise<IndexStatus> {
    const current = await this.status();
    if (!current.initialized) return current;
    if (current.pendingChanges > 0) {
      // `sync` has no -p and never emits JSON: -q + positional path, judge by exit code.
      const result = await execCodegraph(["sync", "-q", this.repoRoot], { timeoutMs: CODEGRAPH_SYNC_TIMEOUT_MS });
      classifyExit(["sync"], result);
      return this.status();
    }
    return current;
  }

  async searchSymbols(query: string, opts: { kind?: string; limit?: number; file?: string } = {}): Promise<CodeSymbol[]> {
    const limit = opts.limit ?? 10;
    // `query` has no file filter, so a narrowed search scans a wider page and keeps one file's hits (see FILE_NARROW_SCAN_LIMIT).
    const args = ["query", query, "-p", this.repoRoot, "-l", String(opts.file ? Math.max(limit, FILE_NARROW_SCAN_LIMIT) : limit), "-j"];
    if (opts.kind) args.push("-k", opts.kind);
    const hits = await runJson<QueryHit[]>(args);
    return hits
      .filter((hit) => !opts.file || fileMatches(hit.node.filePath, opts.file))
      .slice(0, limit)
      .map((hit) => ({
        name: hit.node.name,
        qualifiedName: hit.node.qualifiedName,
        kind: hit.node.kind,
        filePath: hit.node.filePath,
        startLine: hit.node.startLine,
        endLine: hit.node.endLine,
        signature: hit.node.signature,
        language: hit.node.language,
        score: hit.score,
      }));
  }

  async callers(symbol: string, opts: { limit?: number; file?: string } = {}): Promise<CodeSymbol[]> {
    const limit = opts.limit ?? 20;
    const payload = await runRelation("callers", symbol, this.repoRoot, opts, ["-l", String(limit)]);
    return toRelationSymbols(payload, "callers", limit);
  }

  async callees(symbol: string, opts: { limit?: number; file?: string } = {}): Promise<CodeSymbol[]> {
    const limit = opts.limit ?? 20;
    const payload = await runRelation("callees", symbol, this.repoRoot, opts, ["-l", String(limit)]);
    return toRelationSymbols(payload, "callees", limit);
  }

  async dependents(symbol: string, opts: { depth?: number; file?: string } = {}): Promise<CodeSymbol[]> {
    // `impact` takes no row limit; depth is its bound.
    const payload = await runRelation("impact", symbol, this.repoRoot, opts, ["-d", String(opts.depth ?? 2)]);
    return toRelationSymbols(payload, "affected");
  }

  async affectedTests(files: string[]): Promise<AffectedTests> {
    const payload = await runJson<{ changedFiles?: string[]; affectedTests?: string[] }>(
      ["affected", "-p", this.repoRoot, "--stdin", "-j"],
      { stdin: files.join("\n") },
    );
    return { changedFiles: payload.changedFiles ?? [], affectedTests: payload.affectedTests ?? [] };
  }

  async fileOverview(): Promise<FileSummary[]> {
    return runJson<FileSummary[]>(["files", "-p", this.repoRoot, "-j"]);
  }

  async fileSymbols(path: string): Promise<FileSymbolMap> {
    // The whole map in one call: codegraph lists at most 200 symbols within
    // 15,000 characters, and the parser rejects a truncated listing rather
    // than returning its prefix.
    const result = await execCodegraph(["node", "-p", this.repoRoot, "-f", path, "--symbols-only"], {});
    classifyExit(["node"], result);
    return parseFileSymbols(result.stdout, path);
  }
}
