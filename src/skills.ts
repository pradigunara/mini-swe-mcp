import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { execArgv, type RunResult } from "./command.ts";
import { ToolError, clip } from "./workspace.ts";

/** Longest description kept in the catalogue, in characters. */
const MAX_DESCRIPTION = 400;

/**
 * Skills live outside the workspace root by design: they are user-authored
 * instruction sets, often a dotfiles symlink, not part of the project.
 */
export function skillsRoot(): string {
  const configured = process.env.MINI_SWE_MCP_SKILLS?.trim();
  const candidate = configured ? path.resolve(configured) : path.join(homedir(), ".agents", "skills");
  if (!existsSync(candidate)) {
    throw new ToolError(
      "NOT_FOUND",
      `skills directory not found: ${candidate}. Set MINI_SWE_MCP_SKILLS to override.`,
    );
  }
  return realpathSync(candidate);
}

export type SkillMeta = {
  /** Directory name. This is the identifier `load` accepts. */
  name: string;
  description: string;
  /** True when the skill opts out of model invocation. */
  hidden: boolean;
  /** Files beyond SKILL.md, so the caller knows what can be loaded. */
  files: string[];
  /** Frontmatter `name` when it differs from the directory name. */
  alias?: string;
};

type Frontmatter = {
  name?: unknown;
  description?: unknown;
  "disable-model-invocation"?: unknown;
  metadata?: { "short-description"?: unknown };
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function parseFrontmatter(raw: string): { data: Frontmatter; body: string } {
  const match = raw.match(FRONTMATTER);
  if (!match) return { data: {}, body: raw };
  try {
    const data = (Bun.YAML.parse(match[1]!) ?? {}) as Frontmatter;
    return { data: typeof data === "object" ? data : {}, body: raw.slice(match[0].length) };
  } catch {
    // Malformed YAML must not hide a skill. The delimiters are still stripped so
    // the raw `---` block is not re-sent to the model as body text.
    return { data: {}, body: raw.slice(match[0].length) };
  }
}

/** Frontmatter is tiny; reading a whole SKILL.md to find it would scale with file size. */
const HEADER_BYTES = 64 * 1024;

/** Read just the start of a file, enough to contain its frontmatter. */
function readHeader(file: string): string {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const read = readSync(fd, buffer, 0, HEADER_BYTES, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

/**
 * Validate a skill name as a single directory component.
 *
 * This is the primary containment mechanism: a name containing a separator or
 * `..` never reaches the filesystem. Everything else is a second check.
 */
function safeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new ToolError("BAD_ARGUMENT", "skill name is required");
  if (trimmed !== path.basename(trimmed) || trimmed === "." || trimmed === "..") {
    throw new ToolError("BAD_ARGUMENT", `invalid skill name: ${name}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new ToolError("BAD_ARGUMENT", `skill names may only contain letters, digits, dot, dash, underscore: ${name}`);
  }
  return trimmed;
}

/**
 * Resolve a skill directory, following symlinks.
 *
 * Resolving once here is what makes symlinked skill directories work at all: the
 * returned path is compared against resolved file paths later, so the two sides
 * of every containment check are in the same space.
 */
function skillDir(name: string): string {
  const candidate = path.join(skillsRoot(), safeName(name));
  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch {
    throw new ToolError("NOT_FOUND", `no such skill: ${name}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new ToolError("NOT_FOUND", `not a directory: ${name}`);
  }
  return resolved;
}

/** Files inside a skill directory, relative to it, excluding SKILL.md. */
function skillFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      // An unreadable subdirectory should not fail the whole skill.
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(current, entry.name);
      // Symlinks are neither followed nor listed: following them risks cycles
      // (a -> .) and escaping the skill directory.
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(dir, full);
        if (rel !== "SKILL.md") out.push(rel);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** Collapse whitespace so a multi-line YAML description stays one line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * List skills found on disk.
 *
 * The invariant is that everything listed can be loaded: a directory whose name
 * fails validation is skipped, and the directory name is the identifier, because
 * that is what `load` resolves. The frontmatter `name` is reported as `alias`
 * when it differs, since it is often nicer to read but is not addressable.
 *
 * Hidden skills (those marked `disable-model-invocation`) are included by
 * default. That flag assumes a harness with slash-command completion, and an
 * external MCP client has no such UI, so hiding a skill there makes it
 * unreachable rather than merely unlisted.
 */
export function listSkills(options: { includeHidden?: boolean } = {}): SkillMeta[] {
  const includeHidden = options.includeHidden ?? true;
  const root = skillsRoot();
  const out: SkillMeta[] = [];
  const skipped: string[] = [];

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    throw new ToolError("NOT_FOUND", `cannot read skills directory ${root}: ${(error as Error).message}`);
  }

  for (const entry of entries) {
    const dir = path.join(root, entry.name);
    try {
      // statSync follows symlinks, so a symlinked skill directory is included
      // even though its Dirent reports a symlink rather than a directory.
      if (!statSync(dir).isDirectory()) continue;
      safeName(entry.name);

      const skillMd = path.join(dir, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      // A SKILL.md that resolves outside its own directory cannot be loaded, so
      // it must not be advertised. Keeps the invariant "listed implies loadable".
      if (!isInside(realpathSync(skillMd), realpathSync(dir))) {
        skipped.push(`${entry.name} (SKILL.md escapes the skill directory)`);
        continue;
      }

      const { data } = parseFrontmatter(readHeader(skillMd));
      const hidden = data["disable-model-invocation"] === true;
      if (hidden && !includeHidden) continue;

      const rawDescription =
        String(data.description ?? "").trim() ||
        String(data.metadata?.["short-description"] ?? "").trim() ||
        "(no description)";
      // oneLine must come last: clip() puts newlines around its elision marker.
      const description = oneLine(clip(rawDescription, MAX_DESCRIPTION));

      const frontmatterName = typeof data.name === "string" ? data.name.trim() : "";
      const meta: SkillMeta = { name: entry.name, description, hidden, files: skillFiles(dir) };
      if (frontmatterName && frontmatterName !== entry.name) meta.alias = frontmatterName;
      out.push(meta);
    } catch {
      // One broken skill must not hide the rest.
      skipped.push(entry.name);
    }
  }

  if (skipped.length) {
    console.error(`mini-swe-mcp: skipped unreadable or invalid skills: ${skipped.join(", ")}`);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export type LoadedSkill = {
  name: string;
  description: string;
  hidden: boolean;
  /** Frontmatter fields other than name/description, passed through as-is. */
  meta: Record<string, unknown>;
  body: string;
  files: string[];
};

export function loadSkill(name: string): LoadedSkill {
  const dir = skillDir(name);
  const skillMd = path.join(dir, "SKILL.md");
  if (!existsSync(skillMd)) {
    throw new ToolError("NOT_FOUND", `skill ${name} has no SKILL.md`);
  }

  // A skill installed from a git repo can ship SKILL.md as a symlink. `file`
  // already refuses to follow one out of the skill; `load` must agree.
  const real = realpathSync(skillMd);
  if (!isInside(real, dir)) {
    throw new ToolError("ESCAPES_ROOT", `SKILL.md escapes the skill directory: ${name}`);
  }

  const raw = readFileSync(real, "utf8");
  const { data, body } = parseFrontmatter(raw);
  const { name: _n, description: _d, ...meta } = data as Record<string, unknown>;

  return {
    name,
    description: oneLine(String(data.description ?? "")),
    hidden: data["disable-model-invocation"] === true,
    meta,
    body: clip(body.trim(), 40_000),
    files: skillFiles(dir),
  };
}

/** Resolve a path inside a skill and require it to stay there. */
function containedPath(dir: string, relativePath: string): string {
  const candidate = path.resolve(dir, relativePath);
  if (!existsSync(candidate)) {
    throw new ToolError("NOT_FOUND", `no such path in skill: ${relativePath}`);
  }
  // Resolve before comparing, so a symlink pointing out is rejected.
  const real = realpathSync(candidate);
  if (!isInside(real, dir)) {
    throw new ToolError("ESCAPES_ROOT", `path escapes the skill directory: ${relativePath}`);
  }
  return real;
}

export function readSkillFile(name: string, filePath: string): { path: string; content: string } {
  const dir = skillDir(name);
  const real = containedPath(dir, filePath);

  if (!statSync(real).isFile()) {
    throw new ToolError("NOT_FOUND", `not a file in skill ${name}: ${filePath}`);
  }
  const buffer = readFileSync(real);
  if (buffer.subarray(0, 8192).includes(0)) {
    throw new ToolError("IS_BINARY", `binary file: ${filePath}`);
  }
  return { path: path.relative(dir, real), content: clip(buffer.toString("utf8")) };
}

/**
 * Run a script from a skill's own `scripts/` directory.
 *
 * The script runs through its shebang interpreter with the script path as an
 * argument, never through `-c`, so caller-supplied `args` cannot be
 * re-interpreted as shell syntax. A non-executable script still runs this way,
 * which matches how these skills ship.
 *
 * This does execute the script's contents, so a skill is as trusted as its
 * source. Reading is safe; running is not.
 */
export async function runSkillScript(
  name: string,
  script: string,
  options: { args?: string[]; timeout?: number } = {},
): Promise<RunResult> {
  const dir = skillDir(name);
  const scriptsDir = path.join(dir, "scripts");
  if (!existsSync(scriptsDir)) {
    throw new ToolError("NOT_FOUND", `skill ${name} has no scripts/ directory`);
  }

  const realScripts = realpathSync(scriptsDir);
  const candidate = path.resolve(dir, script);
  if (!existsSync(candidate)) {
    throw new ToolError("NOT_FOUND", `no such script in ${name}/scripts/: ${script}`);
  }
  // Resolve symlinks before the prefix check, so scripts/link-out -> /bin/sh is
  // rejected rather than executed.
  const real = realpathSync(candidate);
  if (!isInside(real, realScripts)) {
    throw new ToolError("ESCAPES_ROOT", `scripts must be inside ${name}/scripts/: ${script}`);
  }
  if (!statSync(real).isFile()) {
    throw new ToolError("NOT_FOUND", `not a file: ${script}`);
  }

  const argv = interpreterArgv(real, options.args ?? []);
  return execArgv(argv, { cwd: dir, timeout: options.timeout, cwdLabel: `skills/${name}` });
}

/**
 * Interpreter flags that turn the script path into a command string.
 *
 * `sh -c /path/script` treats the path as a shell command, which would undo the
 * whole no-shell design. Rejected rather than silently allowed.
 */
const COMMAND_FLAGS = new Set(["-c", "--command"]);

/**
 * Build argv for a script: `[interpreter, script, ...args]` from its shebang, or
 * the script itself when it is executable with no shebang.
 */
function interpreterArgv(script: string, args: string[]): string[] {
  let first = "";
  try {
    first = readFileSync(script, "utf8").split("\n", 1)[0] ?? "";
  } catch {
    // Unreadable as text; fall through to direct execution.
  }

  if (first.startsWith("#!")) {
    // trim() removes a trailing \r, so CRLF shebangs parse correctly.
    const parts = first.slice(2).trim().split(/\s+/).filter(Boolean);
    if (parts.length) {
      const offending = parts.slice(1).find((part) => COMMAND_FLAGS.has(part));
      if (offending) {
        throw new ToolError(
          "BAD_ARGUMENT",
          `refusing shebang with ${offending}: the script path would become a shell command. ` +
            "Use a plain interpreter shebang, e.g. #!/usr/bin/env python3.",
        );
      }
      return [...parts, script, ...args];
    }
  }
  if ((statSync(script).mode & 0o111) !== 0) return [script, ...args];

  throw new ToolError(
    "BAD_ARGUMENT",
    `cannot execute ${path.basename(script)}: no shebang and not executable. Add a shebang or chmod +x.`,
  );
}
