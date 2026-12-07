import path from "node:path";
import type { ChangeSet } from "../changes/change-set.js";
import { renameAwareSecretReason } from "../changes/filter.js";
import { readFileAtCommit, resolveCommit } from "../changes/git.js";
import type { CodeMapProvider } from "../codemap/types.js";
import type { Memory } from "../memory/index.js";

/**
 * Shared read-only context handed to every review tool. `changeSet` exists
 * only for change-mode reviews; audit-mode contexts pin `headCommit` alone and
 * every base/merge-base capability must fail explicitly instead of aliasing
 * head.
 */
export interface ToolContext {
  repoRoot: string;
  headCommit: string;
  /** Present only when the review compares revisions (change mode). */
  changeSet?: ChangeSet;
  codeMap: CodeMapProvider;
  memory: Memory | null;
  /**
   * Optional per-session observer for pinned reads (audit coverage evidence;
   * change-mode coverage ledger). Fired for every successful read; read_code
   * additionally supplies the observed line window, `range.endLine === null`
   * meaning open-ended. Callers that only need the path may ignore it.
   */
  readObserver?: (path: string, revision: ReviewRevision, range?: { startLine: number; endLine: number | null }) => void;
  /**
   * Optional per-session observer for raw diff hunks (change-mode coverage
   * ledger): fired by get_change when raw hunk lines are returned to the
   * session — by explicit `path`+`hunkIndex` paging, or by a listing (file
   * overview, hunk-index listing) that inlines the hunk's complete body.
   * Body-less listing entries (file labels, bare hunk headers, omitted
   * notices) and mechanically collected candidate evidence never count.
   */
  hunkObserver?: (path: string, hunkIndex: number) => void;
  /**
   * Change-mode secret-path guard (change-mode filter): when true, the pinned read channels
   * (`read_code`, `search_text`, collector evidence reads) refuse paths the
   * non-overridable secret gate excludes, so an excluded file's content
   * cannot reach a session through anything but the SDK's builtin filesystem
   * tools — which read the working tree, not the pinned revision, and are
   * outside this gate. Audit contexts never set it: audit behavior is
   * deliberately unchanged.
   */
  blockSecretPaths?: boolean;
}

export type ReviewRevision = "head" | "base" | "merge-base";

// Legacy/bootstrap contexts may contain ref names. Resolve each once per context,
// never on each read (where a moving branch could silently change the evidence).
const revisions = new WeakMap<ToolContext, Map<ReviewRevision, Promise<string>>>();

export async function resolveReviewRevision(ctx: ToolContext, revision: ReviewRevision = "head"): Promise<string> {
  if (revision !== "head" && revision !== "base" && revision !== "merge-base") {
    throw new Error("revision must be head, base, or merge-base");
  }
  let cached = revisions.get(ctx);
  if (!cached) {
    cached = new Map();
    revisions.set(ctx, cached);
  }
  let commit = cached.get(revision);
  if (!commit) {
    const ref = revision === "head"
      ? ctx.changeSet?.headCommit ?? ctx.headCommit
      : revision === "base"
        ? ctx.changeSet?.baseCommit ?? ctx.changeSet?.base
        : ctx.changeSet?.mergeBase;
    if (ref === undefined) {
      throw new Error(`revision "${revision}" is not available in this review mode (no comparison revisions)`);
    }
    commit = /^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(ref)
      ? Promise.resolve(ref)
      : resolveCommit(ctx.repoRoot, ref);
    cached.set(revision, commit);
  }
  return commit;
}

/** Read only the explicitly requested path at the selected immutable snapshot. */
export async function readReviewFile(ctx: ToolContext, relPath: string, revision: ReviewRevision = "head"): Promise<{
  path: string; revision: ReviewRevision; commit: string; content: string | null;
}> {
  const absolute = safeResolve(ctx.repoRoot, relPath);
  if (!absolute) throw new Error("invalid repository-relative path");
  const normalized = path.relative(path.resolve(ctx.repoRoot), absolute).split(path.sep).join("/");
  if (ctx.blockSecretPaths) {
    // Rename-aware (F-183): the changeset's own renames cannot launder a
    // secret past the gate that excluded it.
    const reason = renameAwareSecretReason(ctx.changeSet, normalized);
    if (reason !== undefined) {
      throw new Error(`${JSON.stringify(normalized)} is a ${reason} and is excluded from this review; its content is never sent to a model. Report the change from the file-list metadata instead.`);
    }
  }
  const commit = await resolveReviewRevision(ctx, revision);
  const content = await readFileAtCommit(ctx.repoRoot, commit, normalized);
  if (content !== null) ctx.readObserver?.(normalized, revision);
  return { path: normalized, revision, commit, content };
}

export function toolError(name: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `ERROR (${name}): ${message}`;
}

/** Resolve a repo-relative path; reject traversal even when it stays in the repo. */
export function safeResolve(repoRoot: string, relPath: string): string | null {
  if (typeof relPath !== "string" || relPath.includes("\0") ||
      path.isAbsolute(relPath) || path.win32.isAbsolute(relPath) ||
      /^[a-z]:/i.test(relPath) || relPath.split(/[\\/]/).includes("..")) return null;
  const normalized = relPath.split("/").filter((part) => part && part !== ".").join("/");
  if (!normalized) return null;
  const root = path.resolve(repoRoot);
  const resolved = path.resolve(root, normalized);
  const relative = path.relative(root, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return resolved;
}
