import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { execArgv, type RunResult } from "./command.ts";
import { ToolError, clip } from "./workspace.ts";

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
  name: string;
  description: string;
  /** True when the skill opts out of model invocation. */
  hidden: boolean;
  /** Files beyond SKILL.md, for the caller to know what can be loaded. */
  files: string[];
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
    return { data, body: raw.slice(match[0].length) };
  } catch {
    // Malformed YAML should not hide a skill; fall back to the raw body.
    return { data: {}, body: raw };
  }
}

/** Files inside a skill directory, relative to it, excluding SKILL.md. */
function skillFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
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

/**
 * Validate a skill name as a single directory component.
 *
 * This is the whole containment story for `load` and `file`: a name containing a
 * separator or `..` never reaches the filesystem, so no escape is possible
 * regardless of what else the caller sends.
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

function skillDir(name: string): string {
  const dir = path.join(skillsRoot(), safeName(name));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new ToolError("NOT_FOUND", `no such skill: ${name}`);
  }
  return dir;
}

/**
 * List skills found on disk.
 *
 * Hidden skills (those marked `disable-model-invocation`) are included by
 * default. That flag assumes a harness that offers slash-command completion, and
 * an external MCP client has no such UI, so hiding a skill there makes it
 * unreachable rather than merely unlisted. Each entry reports `hidden`, so the
 * model still knows which ones the user is expected to request explicitly.
 */
export function listSkills(options: { includeHidden?: boolean } = {}): SkillMeta[] {
  const includeHidden = options.includeHidden ?? true;
  const root = skillsRoot();
  const out: SkillMeta[] = [];

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const skillMd = path.join(dir, "SKILL.md");
    if (!existsSync(skillMd)) continue;

    const { data } = parseFrontmatter(readFileSync(skillMd, "utf8"));
    const hidden = data["disable-model-invocation"] === true;
    if (hidden && !includeHidden) continue;

    const description =
      String(data.description ?? "").trim() ||
      String(data.metadata?.["short-description"] ?? "").trim() ||
      "(no description)";

    out.push({ name: String(data.name ?? entry.name), description, hidden, files: skillFiles(dir) });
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
  const raw = readFileSync(path.join(dir, "SKILL.md"), "utf8");
  const { data, body } = parseFrontmatter(raw);

  const { name: _n, description: _d, ...meta } = data as Record<string, unknown>;
  return {
    name: String(data.name ?? name),
    description: String(data.description ?? "").trim(),
    hidden: data["disable-model-invocation"] === true,
    meta,
    body: clip(body.trim(), 40_000),
    files: skillFiles(dir),
  };
}

/**
 * Read a file that lives inside a skill directory.
 *
 * `resolve` plus an explicit prefix check rejects `..` traversal and symlinks
 * that point out of the skill, so this cannot be used to read arbitrary files.
 */
export function readSkillFile(name: string, filePath: string): { path: string; content: string } {
  const dir = skillDir(name);
  const target = path.resolve(dir, filePath);
  const realTarget = existsSync(target) ? realpathSync(target) : target;

  if (realTarget !== dir && !realTarget.startsWith(dir + path.sep)) {
    throw new ToolError("ESCAPES_ROOT", `path escapes the skill directory: ${filePath}`);
  }
  if (!existsSync(realTarget) || !statSync(realTarget).isFile()) {
    throw new ToolError("NOT_FOUND", `no such file in skill ${name}: ${filePath}`);
  }

  const buffer = readFileSync(realTarget);
  if (buffer.subarray(0, 8192).includes(0)) {
    throw new ToolError("IS_BINARY", `binary file: ${filePath}`);
  }
  return { path: path.relative(dir, realTarget), content: clip(buffer.toString("utf8")) };
}

/**
 * Run a script from a skill's own `scripts/` directory.
 *
 * The script is executed through its shebang interpreter with the script path as
 * an argument, never through `-c`, so caller-supplied `args` cannot be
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

  const target = path.resolve(dir, script);
  if (!target.startsWith(scriptsDir + path.sep)) {
    throw new ToolError("ESCAPES_ROOT", `scripts must be inside ${name}/scripts/: ${script}`);
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw new ToolError("NOT_FOUND", `no such script in ${name}/scripts/: ${script}`);
  }

  const argv = interpreterArgv(target, options.args ?? []);
  return execArgv(argv, { cwd: dir, timeout: options.timeout, cwdLabel: `skills/${name}` });
}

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
    const parts = first.slice(2).trim().split(/\s+/).filter(Boolean);
    if (parts.length) return [...parts, script, ...args];
  }
  if (existsSync(script) && (statSync(script).mode & 0o111) !== 0) return [script, ...args];

  throw new ToolError(
    "BAD_ARGUMENT",
    `cannot execute ${path.basename(script)}: no shebang and not executable. Add a shebang or chmod +x.`,
  );
}
