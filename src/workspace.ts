import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

/** Error codes surfaced to callers, both over MCP and inside the code sandbox. */
export type ToolErrorCode =
  | "ESCAPES_ROOT"
  | "NOT_FOUND"
  | "NOT_A_FILE"
  | "NOT_A_DIRECTORY"
  | "IS_BINARY"
  | "AMBIGUOUS_MATCH"
  | "NO_MATCH"
  | "BLOCKED"
  | "TIMEOUT"
  | "BAD_ARGUMENT";

export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/**
 * Workspace root, resolved once so symlink comparisons are stable.
 *
 * This is mutable on purpose: a Bun worker does not observe `process.env`
 * mutations made after the process started, so the sandbox worker receives the
 * root over postMessage and calls `configureRoot` before touching any path.
 */
let currentRoot = realpathSync(path.resolve(process.env.MINI_SWE_MCP_ROOT || process.cwd()));

export function workspaceRoot(): string {
  return currentRoot;
}

export function configureRoot(dir: string): void {
  currentRoot = realpathSync(path.resolve(dir));
}

function insideRoot(candidate: string): boolean {
  return candidate === currentRoot || candidate.startsWith(currentRoot + path.sep);
}

/**
 * Resolve a caller-supplied path and require it to stay inside ROOT.
 *
 * Symlinks are followed before the check, so a link pointing outside the root is
 * rejected. For paths that do not exist yet, the nearest existing ancestor is
 * resolved instead, which keeps `writeFile` from escaping through a symlinked
 * parent directory.
 */
export function confine(input: string): string {
  const absolute = path.resolve(currentRoot, input);

  let probe = absolute;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const realProbe = realpathSync(probe);
  const remainder = path.relative(probe, absolute);
  const resolved = remainder ? path.join(realProbe, remainder) : realProbe;

  if (!insideRoot(resolved)) {
    throw new ToolError("ESCAPES_ROOT", `path escapes workspace root ${currentRoot}: ${input}`);
  }
  return resolved;
}

export function relative(p: string): string {
  return p === currentRoot ? "." : path.relative(currentRoot, p);
}

/** Cap a string in the middle so both the start and the end survive. */
export function clip(text: string, limit = 30_000): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  const elided = text.length - limit;
  return `${text.slice(0, half)}\n\n... [${elided} chars elided] ...\n\n${text.slice(-half)}`;
}
