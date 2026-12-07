/** A code symbol as surfaced by the structural index. */
export interface CodeSymbol {
  name: string;
  qualifiedName: string;
  kind: string;
  filePath: string;
  startLine: number;
  endLine?: number;
  signature?: string;
  language?: string;
  score?: number;
  /**
   * Line tying this row to the definition a relation was walked from: for a
   * caller, where it calls that definition; for a callee, where that
   * definition calls it. Only relation results carry it, and only the first
   * site is reported when a row references the other on several lines.
   */
  callLine?: number;
}

/** One definition listed by a file's symbol map. */
export interface FileSymbol {
  name: string;
  kind: string;
  startLine: number;
}

/**
 * The symbols one file defines and the indexed files that use it — the
 * per-file view a change's structural map is built from. `path` is the path
 * the map describes: the index's own spelling when `indexed`, the requested
 * path otherwise.
 */
export interface FileSymbolMap {
  path: string;
  /** False when no indexed file matches the requested path (unknown, or a file codegraph does not parse). */
  indexed: boolean;
  /** Definitions in source order; no nesting information. A file with more than 200 nodes lists the first 200 only. */
  symbols: FileSymbol[];
  /** Indexed files that depend on this one (codegraph lists the first 8). */
  usedBy: string[];
}

export interface FileSummary {
  path: string;
  language: string;
  nodeCount: number;
  size: number;
}

export interface IndexStatus {
  initialized: boolean;
  available: boolean;
  lastIndexed: string | null;
  nodeCount: number;
  edgeCount: number;
  fileCount: number;
  pendingChanges: number;
  version?: string;
}

export interface AffectedTests {
  changedFiles: string[];
  affectedTests: string[];
}

/**
 * Structural view over the codebase ("what the code is now"). Implementations:
 * CodeGraphCliAdapter (external CLI, JSON-only) and DegradedCodeMap
 * (no structural queries, file-level only). Completely decoupled from the
 * semantic Repository Memory.
 */
export interface CodeMapProvider {
  readonly kind: "codegraph" | "degraded";
  /** False when structural queries are unavailable (degraded mode). */
  readonly structuralQueries: boolean;
  status(): Promise<IndexStatus>;
  /** Sync the index if one exists; never initializes a new index. */
  ensureSynced(): Promise<IndexStatus>;
  /**
   * `file` (repository-relative) narrows the definitions a name resolves to
   * before anything is walked or filtered: the way to pin a common name such
   * as `constructor` to the one definition in that file.
   */
  searchSymbols(query: string, opts?: { kind?: string; limit?: number; file?: string }): Promise<CodeSymbol[]>;
  callers(symbol: string, opts?: { limit?: number; file?: string }): Promise<CodeSymbol[]>;
  callees(symbol: string, opts?: { limit?: number; file?: string }): Promise<CodeSymbol[]>;
  dependents(symbol: string, opts?: { depth?: number; file?: string }): Promise<CodeSymbol[]>;
  affectedTests(files: string[]): Promise<AffectedTests>;
  fileOverview(): Promise<FileSummary[]>;
  /**
   * Symbols defined in one file and the indexed files using it; `indexed` is
   * false when the path is not an indexed file. Optional only because
   * bootstrap's inline no-structure context (memory/bootstrap.ts) predates it
   * — both real providers implement it, and callers fall back to "not
   * indexed" when a provider does not.
   */
  fileSymbols?(path: string): Promise<FileSymbolMap>;
}

export function symbolKeyOf(symbol: CodeSymbol): string {
  return symbol.qualifiedName || symbol.name;
}
