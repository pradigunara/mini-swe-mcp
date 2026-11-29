import { DEFAULT_TIMEOUT, MAX_TIMEOUT, runCommand } from "./command.ts";
import { emit } from "./events.ts";
import { editFile, glob, grep, listDir, readFile, writeFile } from "./tools.ts";
import { workspaceRoot } from "./workspace.ts";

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
 * Time one tool call and emit it for the supervising UI.
 *
 * The tools are a mix of sync and async, so both shapes are handled here rather
 * than at seven call sites. A rejection is reported and rethrown untouched, so
 * sandbox code still sees the original error with its `code`.
 */
function timed<R>(tool: string, target: string, run: () => R): R {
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
export function createApi(remainingSeconds?: () => number) {
  const run = (command: string, options: { cwd?: string; timeout?: number } = {}) =>
    runCommand(command, { ...options, cap: remainingSeconds?.() });

  return {
    root: workspaceRoot(),
    readFile: (input: string, options: { offset?: number; limit?: number } = {}) =>
      timed("readFile", input, () => readFile(input, options)),
    writeFile: (input: string, content: string) =>
      timed("writeFile", input, () => writeFile(input, content)),
    editFile: (
      input: string,
      oldString: string,
      newString: string,
      options: { replaceAll?: boolean } = {},
    ) => timed("editFile", input, () => editFile(input, oldString, newString, options)),
    listDir: (input = ".") => timed("listDir", input, () => listDir(input)),
    glob: (pattern: string, options: { path?: string } = {}) =>
      timed("glob", pattern, () => glob(pattern, options)),
    grep: (pattern: string, options: Parameters<typeof grep>[1] = {}) =>
      timed("grep", pattern, () => grep(pattern, options)),
    run: (command: string, options: { cwd?: string; timeout?: number } = {}) =>
      timed("run", command, () => run(command, options)),
  };
}

export type SandboxApi = ReturnType<typeof createApi>;

/**
 * Human and model readable description of the sandbox API.
 *
 * This lives next to the implementation so the two cannot drift: the `code`
 * tool's description is built from this string.
 */
export const API_DOC = `Inside the sandbox, an object named \`tools\` is available. \`run\` is also bound as a
bare global, so \`await run("ls")\` works without the prefix. All paths are relative to
the workspace root unless absolute and inside it. Failures throw an Error whose
\`code\` is one of: ESCAPES_ROOT, NOT_FOUND, NOT_A_FILE, NOT_A_DIRECTORY, IS_BINARY,
AMBIGUOUS_MATCH, NO_MATCH, BLOCKED, TIMEOUT, BAD_ARGUMENT.

  tools.root                      // absolute workspace root
  tools.readFile(path, { offset?, limit? })
      -> { path, startLine, content, totalLines }
  tools.writeFile(path, content)  -> { path, bytes }
  tools.editFile(path, oldString, newString, { replaceAll? })
      -> { path, replaced }        // throws AMBIGUOUS_MATCH unless unique or replaceAll
  tools.listDir(path?)            -> { path, entries: [{ name, type, size? }], truncated }
  tools.glob(pattern, { path? })  -> string[]
  tools.grep(pattern, { path?, glob?, ignoreCase?, fixed? })
      -> [{ file, line, text }]
  tools.run(command, { cwd?, timeout? })
      -> { code, output, timedOut, cwd, ms, argv }

\`run\` executes ONE command with no shell: chaining, pipes, redirection, globbing, and
variable expansion are rejected. Compose here instead. Use \`cwd\` instead of \`cd\`, and
\`tools.glob\` instead of a glob argument.

\`timeout\` is in seconds and is clamped to the time left in the \`code\` call, so a long
command needs a larger \`code\` timeout as well. Default ${DEFAULT_TIMEOUT}s, ceiling
${MAX_TIMEOUT}s, both set by TINYSWE_MCP_TIMEOUT and TINYSWE_MCP_MAX_TIMEOUT.

  // a slow test suite: raise both layers
  // code({ timeout: 600, code: 'return await run("bun run test")' })

  // instead of: cd sub && bun test
  await run("bun test", { cwd: "sub" });

  // instead of: grep -r TODO src
  const hits = tools.grep("TODO", { path: "src" });

  // instead of: for f in *.ts; do ...; done
  for (const f of tools.glob("**/*.ts")) {
    const { content } = tools.readFile(f, { limit: 1 });
  }`;
