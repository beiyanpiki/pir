import { createHash } from "node:crypto";
import { readFileSync, readdirSync, type Dirent } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Which pir build produced a run: its version and a digest of its compiled
 * code. A run checkpoint records it so that a `--resume` can tell when it
 * continues a run under a build other than the one that started it — the
 * prompts, the tool schemas and the supervisor may differ. The digest is
 * taken from the installed files, so a rebuilt or uncommitted checkout is
 * told apart from the release it grew out of, which the package version
 * alone cannot do.
 *
 * Every compiled module is read once per process, the first time a run asks;
 * commands that run no review never pay for it. The web assets are not part
 * of a review and are left out.
 */

export interface BuildIdentity {
  version: string;
  digest: string;
}

let cached: BuildIdentity | undefined;

export function buildIdentity(): BuildIdentity {
  if (cached) return cached;
  // dist/core/build-identity.js -> dist; the package root is one level up.
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  cached = { version: packageVersion(path.resolve(dist, "..")), digest: digestOf(dist) };
  return cached;
}

function packageVersion(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function digestOf(dist: string): string {
  const hash = createHash("sha256");
  for (const file of compiledModules(dist)) {
    hash.update(file);
    hash.update("\0");
    hash.update(createHash("sha256").update(readFileSync(path.join(dist, file))).digest("hex"));
    hash.update("\n");
  }
  return hash.digest("hex");
}

/** Compiled modules under `dist`, by package-relative POSIX path, in order; the web assets are skipped. */
function compiledModules(dist: string): string[] {
  const files: string[] = [];
  const walk = (relative: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(path.join(dist, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // dist/web is the built UI, not code a review runs.
        if (!relative && entry.name === "web") continue;
        walk(child);
      } else if (entry.isFile() && child.endsWith(".js")) {
        files.push(child);
      }
    }
  };
  walk("");
  return files.sort();
}
