import path from "node:path";

import { DEFAULT_TIMEOUT, MAX_TIMEOUT, runCommand } from "./command.ts";
import { emit } from "./events.ts";
import { discoverInstructions } from "./instructions.ts";
import { editFile, glob, grep, listDir, readFile, writeFile } from "./tools.ts";
import { confine, workspaceRoot } from "./workspace.ts";

/** Keep one event line short; the UI truncates further to fit its column. */
function short(text: string, max = 90): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The failure kind, which is what a UI needs and all it has room for. */
function errorCode(error: unknown): string {
  const code = (error as { code?: string } | undefined)?.code;
  return code ?? "error";
}

/**
 * A compact outcome per tool, sized for one screen line.
 *
 * Generic `JSON.stringify` length would be uniform but meaningless: "1.2k" says
 * nothing about whether a read succeeded. These say what happened in a few
 * characters, which is the whole point of the view.
 */
function summarise(tool: string, value: unknown): string {
  try {
    const record = value as Record<string, unknown>;
    switch (tool) {
      case "readFile":
        return `${(record.content as string).length} ch`;
      case "writeFile":
        return `+${record.bytes} b`;
      case "editFile": {
        const replaced = record.replaced as number;
        return `${replaced} edit${replaced === 1 ? "" : "s"}`;
      }
      case "listDir":
        return `${(record.entries as unknown[]).length} entries`;
      case "glob":
        return `${(value as unknown[]).length} paths`;
      case "grep":
        return `${(value as unknown[]).length} hits`;
      case "run":
        return record.timedOut ? `exit ${record.code} timeout` : `exit ${record.code}`;
      default:
        return "";
    }
  } catch {
    return "";
  }
}

/**
 * Discovered instruction files, accumulated for one `code` call.
 *
 * The worker is fresh on every call, so what was already delivered lives in the
 * parent and arrives here as `known`; whatever this call finds is returned and
 * the parent merges it. Without that split, the same AGENTS.md would be pasted
 * into every result.
 */
export type Discovery = {
  known: Set<string>;
  blocks: string[];
  paths: string[];
};

/**
 * Time one tool call and emit it for the supervising UI.
 *
 * The tools are a mix of sync and async, so both shapes are handled here rather
 * than at seven call sites. A rejection is reported and rethrown untouched, so
 * sandbox code still sees the original error with its `code`.
 *
 * `dir` is the directory the call touches, if it has one. Discovery hangs here
 * because this is the single choke point every tool already passes through, so
 * no tool can be added without also reporting where it worked.
 */
function timed<R>(
  tool: string,
  target: string,
  run: () => R,
  discovery?: Discovery,
  dir?: string,
): R {
  if (discovery && dir !== undefined) {
    // Never let discovery break the tool it is describing.
    try {
      const found = discoverInstructions(dir, discovery.known);
      for (const file of found.paths) discovery.known.add(file);
      discovery.blocks.push(...found.blocks);
      discovery.paths.push(...found.paths);
    } catch {
      // A missing or unreadable instruction file is not a tool failure.
    }
  }

  const started = Date.now();
  const label = short(target);
  const report = (ok: boolean, detail: string): void =>
    emit({ t: "op", tool, target: label, ms: Date.now() - started, ok, detail });

  try {
    const value = run();
    if (value instanceof Promise) {
      return value.then(
        (settled: unknown) => {
          report(true, summarise(tool, settled));
          return settled;
        },
        (error: unknown) => {
          report(false, errorCode(error));
          throw error;
        },
      ) as R;
    }
    report(true, summarise(tool, value));
    return value;
  } catch (error) {
    report(false, errorCode(error));
    throw error;
  }
}

/**
 * The API available inside the `code` sandbox.
 *
 * Tool failures throw an Error with a `code` property, so sandbox code can catch
 * and branch on the failure kind instead of pattern-matching prose.
 *
 * `remainingSeconds` reports the time left in the outer `code` budget, so `run`
 * clamps to it. Without that, `run(cmd, { timeout: 600 })` inside a call with
 * 20s left would be killed by the worker with no explanation.
 *
 * Each call is wrapped by `timed` so a viewer can show what the agent did inside
 * a `code` call, which is invisible from outside: the gateway sees one MCP call
 * and no detail. The wrapper is a single choke point, so no tool can be added
 * without being reported.
 */
export function createApi(remainingSeconds?: () => number, discovery?: Discovery) {
  const run = (
    command: string,
    options: { cwd?: string; timeout?: number; raw?: boolean } = {},
  ) => runCommand(command, { ...options, cap: remainingSeconds?.() });

  /** The directory a path argument lives in, resolved, or undefined. */
  const dirOf = (input: string): string | undefined => {
    try {
      return path.dirname(confine(input));
    } catch {
      return undefined;
    }
  };
  /** A directory argument, resolved, or undefined. */
  const asDir = (input: string | undefined): string | undefined => {
    try {
      return confine(input ?? ".");
    } catch {
      return undefined;
    }
  };

  return {
    root: workspaceRoot(),
    readFile: (input: string, options: { offset?: number; limit?: number } = {}) =>
      timed("readFile", input, () => readFile(input, options), discovery, dirOf(input)),
    writeFile: (input: string, content: string) =>
      timed("writeFile", input, () => writeFile(input, content), discovery, dirOf(input)),
    editFile: (
      input: string,
      oldString: string,
      newString: string,
      options: { replaceAll?: boolean } = {},
    ) =>
      timed(
        "editFile",
        input,
        () => editFile(input, oldString, newString, options),
        discovery,
        dirOf(input),
      ),
    listDir: (input = ".") =>
      timed("listDir", input, () => listDir(input), discovery, asDir(input)),
    glob: (pattern: string, options: { path?: string } = {}) =>
      timed("glob", pattern, () => glob(pattern, options), discovery, asDir(options.path)),
    grep: (pattern: string, options: Parameters<typeof grep>[1] = {}) =>
      timed("grep", pattern, () => grep(pattern, options), discovery, asDir(options.path)),
    // `run` deliberately does not discover. It is a shell command, and the path
    // it touches is only knowable from its arguments; guessing there would fire
    // on every `git status`. File tools know the directory, so they carry it.
    run: (command: string, options: { cwd?: string; timeout?: number; raw?: boolean } = {}) =>
      timed("run", command, () => run(command, options)),
  };
}

export type SandboxApi = ReturnType<typeof createApi>;

/**
 * Human and model readable description of the sandbox API.
 *
 * This lives next to the implementation so the two cannot drift: the `code`
 * tool's description is built from this string.
 *
 * Kept terse because this text is resent on every request. The long worked
 * examples that used to be here were removed: each one showed how to replace a
 * rejected shell idiom, and the `BAD_ARGUMENT` error already names that
 * replacement at the moment it is needed, which is both cheaper and better
 * timed. What stays is what nothing else states: the error codes to branch on,
 * and the fact that a `run` timeout is clamped by the enclosing `code` budget.
 */
export const API_DOC = `Inside \`code\`, \`tools\` holds the file and command API, and \`run\` is also a bare
global. Paths are relative to the workspace root unless absolute and inside it.
Failures throw an Error whose \`code\` is one of: ESCAPES_ROOT, NOT_FOUND, NOT_A_FILE,
NOT_A_DIRECTORY, IS_BINARY, AMBIGUOUS_MATCH, NO_MATCH, BLOCKED, TIMEOUT, BAD_ARGUMENT.

  tools.root
  tools.readFile(path, {offset?, limit?})              -> {path, startLine, content, totalLines}
  tools.writeFile(path, content)                       -> {path, bytes}
  tools.editFile(path, old, new, {replaceAll?})        -> {path, replaced}  // unique or replaceAll
  tools.listDir(path?)                                 -> {path, entries, truncated}
  tools.glob(pattern, {path?})                         -> string[]
  tools.grep(pattern, {path?, glob?, ignoreCase?, fixed?}) -> [{file, line, text}]
  tools.run(command, {cwd?, timeout?, raw?})          -> {code, output, timedOut, cwd, ms, argv, rtk?}

\`run\` executes ONE command with no shell: no pipes, chaining, redirection, globbing, or
expansion. Compose here instead; use \`cwd\` rather than \`cd\`, and \`tools.glob\` rather
than a glob argument. \`timeout\` is in seconds, clamped to the time left in the \`code\`
call, so a long command needs a larger \`code\` timeout too.
Default ${DEFAULT_TIMEOUT}s, ceiling ${MAX_TIMEOUT}s, set by TINYSWE_MCP_TIMEOUT and
TINYSWE_MCP_MAX_TIMEOUT.

When \`rtk\` is enabled on this server, the output of commands it filters (git, ls, wc,
find, and similar) is a summary and the result carries \`rtk: true\`. Pass \`raw: true\` to
get the output verbatim. Programs that wrap another program (shells, env, xargs, rtk,
timeout, ...) are refused, because they would put the real program past the check.`;
