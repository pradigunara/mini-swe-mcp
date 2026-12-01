import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { ToolError, clip, confine, relative } from "./workspace.ts";

export const MAX_READ_LINES = 2_000;
const MAX_LIST_ENTRIES = 500;
const MAX_GREP_HITS = 500;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build"]);

export type DirEntry = { name: string; type: "dir" | "file"; size?: number };
export type GrepHit = { file: string; line: number; text: string };

function isBinary(file: string): boolean {
  try {
    const handle = Bun.file(file);
    if (handle.size > 5_000_000) return true;
    const buffer = readFileSync(file);
    return buffer.subarray(0, 8192).includes(0);
  } catch {
    return true;
  }
}

export function readFile(
  input: string,
  options: { offset?: number; limit?: number } = {},
): { path: string; startLine: number; content: string; totalLines: number } {
  const target = confine(input);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new ToolError("NOT_FOUND", `not a file: ${input}`);
  }
  if (!stat.isFile()) throw new ToolError("NOT_A_FILE", `not a file: ${input}`);
  if (isBinary(target)) throw new ToolError("IS_BINARY", `binary file, ${stat.size} bytes: ${input}`);

  const start = Math.max(1, Math.floor(options.offset ?? 1));
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? MAX_READ_LINES), MAX_READ_LINES));

  const lines = readFileSync(target, "utf8").split("\n");
  const slice = lines.slice(start - 1, start - 1 + limit);
  // No width padding: at 7 characters per line it cost more than the escaping
  // did, and `startLine` already tells the reader where the numbering starts.
  const numbered = slice.map((line, index) => `${start + index}\t${line}`).join("\n");

  return {
    path: relative(target),
    startLine: start,
    content: slice.length ? clip(numbered) : `(no lines at offset ${start})`,
    totalLines: lines.length,
  };
}

export function writeFile(input: string, content: string): { path: string; bytes: number } {
  const target = confine(input);
  try {
    if (statSync(target).isDirectory()) {
      throw new ToolError("NOT_A_FILE", `path is a directory: ${input}`);
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
  return { path: relative(target), bytes: Buffer.byteLength(content, "utf8") };
}

export function editFile(
  input: string,
  oldString: string,
  newString: string,
  options: { replaceAll?: boolean } = {},
): { path: string; replaced: number } {
  if (oldString === newString) throw new ToolError("BAD_ARGUMENT", "oldString and newString are identical");
  const target = confine(input);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new ToolError("NOT_FOUND", `not a file: ${input}`);
  }
  if (!stat.isFile()) throw new ToolError("NOT_A_FILE", `not a file: ${input}`);

  const text = readFileSync(target, "utf8");
  const occurrences = text.split(oldString).length - 1;
  if (occurrences === 0) throw new ToolError("NO_MATCH", `oldString not found in ${input}`);
  if (occurrences > 1 && !options.replaceAll) {
    throw new ToolError(
      "AMBIGUOUS_MATCH",
      `oldString appears ${occurrences} times in ${input}; add surrounding context or set replaceAll`,
    );
  }

  const replaced = options.replaceAll ? occurrences : 1;
  const updated = options.replaceAll
    ? text.split(oldString).join(newString)
    : text.replace(oldString, newString);
  writeFileSync(target, updated, "utf8");
  return { path: relative(target), replaced };
}

export function listDir(input = "."): { path: string; entries: DirEntry[]; truncated: boolean } {
  const target = confine(input);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new ToolError("NOT_FOUND", `not a directory: ${input}`);
  }
  if (!stat.isDirectory()) throw new ToolError("NOT_A_DIRECTORY", `not a directory: ${input}`);

  const all = readdirSync(target, { withFileTypes: true }).sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  const entries = all.slice(0, MAX_LIST_ENTRIES).map((entry): DirEntry => {
    if (entry.isDirectory()) return { name: entry.name, type: "dir" };
    try {
      return { name: entry.name, type: "file", size: statSync(path.join(target, entry.name)).size };
    } catch {
      return { name: entry.name, type: "file" };
    }
  });

  return { path: relative(target), entries, truncated: all.length > entries.length };
}

export function glob(pattern: string, options: { path?: string } = {}): string[] {
  const base = confine(options.path ?? ".");
  try {
    if (!statSync(base).isDirectory()) throw new ToolError("NOT_A_DIRECTORY", `not a directory: ${options.path}`);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("NOT_FOUND", `not a directory: ${options.path ?? "."}`);
  }

  const found: string[] = [];
  for (const match of new Bun.Glob(pattern).scanSync({ cwd: base, onlyFiles: true })) {
    found.push(path.join(relative(base), match));
    if (found.length >= MAX_LIST_ENTRIES) break;
  }
  return found.sort();
}

export function grep(
  pattern: string,
  options: { path?: string; glob?: string; ignoreCase?: boolean; fixed?: boolean } = {},
): GrepHit[] {
  const base = confine(options.path ?? ".");

  const regex = new RegExp(options.fixed ? escapeRegex(pattern) : pattern, options.ignoreCase ? "i" : "");
  const matcher = options.glob ? new Bun.Glob(options.glob) : null;
  /**
   * A glob with no slash filters by file name at any depth.
   *
   * This is what `rg -g '*.ts'` does, and it is what the caller means: the
   * obvious way to write "TypeScript files" must not silently mean "TypeScript
   * files directly in this one directory". Matching the whole relative path made
   * `glob: "*.ts"` return nothing for a nested tree, and an empty result reads as
   * "no matches" rather than as a filter mistake.
   */
  const matchByName = options.glob !== undefined && !options.glob.includes("/");

  const hits: GrepHit[] = [];
  const walk = (dir: string): void => {
    if (hits.length >= MAX_GREP_HITS) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (hits.length >= MAX_GREP_HITS) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!entry.isFile() || isBinary(full)) continue;
      if (matcher && !matcher.match(matchByName ? entry.name : path.relative(base, full))) continue;

      const lines = readFileSync(full, "utf8").split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        if (regex.test(lines[index] ?? "")) {
          hits.push({ file: relative(full), line: index + 1, text: lines[index] ?? "" });
          if (hits.length >= MAX_GREP_HITS) return;
        }
      }
    }
  };

  let stat;
  try {
    stat = statSync(base);
  } catch {
    throw new ToolError("NOT_FOUND", `not a path: ${options.path ?? "."}`);
  }

  if (stat.isFile()) {
    const lines = readFileSync(base, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (regex.test(line)) hits.push({ file: relative(base), line: index + 1, text: line });
    });
  } else {
    walk(base);
  }
  return hits;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
