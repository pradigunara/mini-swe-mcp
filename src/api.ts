import { runCommand } from "./command.ts";
import { editFile, glob, grep, listDir, readFile, writeFile } from "./tools.ts";
import { workspaceRoot } from "./workspace.ts";

/**
 * The API available inside the `code` sandbox.
 *
 * Tool failures throw an Error with a `code` property, so sandbox code can catch
 * and branch on the failure kind instead of pattern-matching prose.
 */
export function createApi() {
  return {
    root: workspaceRoot(),
    readFile,
    writeFile,
    editFile,
    listDir,
    glob,
    grep,
    run: runCommand,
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

  // instead of: cd sub && bun test
  await run("bun test", { cwd: "sub" });

  // instead of: grep -r TODO src
  const hits = tools.grep("TODO", { path: "src" });

  // instead of: for f in *.ts; do ...; done
  for (const f of tools.glob("**/*.ts")) {
    const { content } = tools.readFile(f, { limit: 1 });
  }`;
