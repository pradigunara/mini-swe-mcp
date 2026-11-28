import { runBash } from "./bash.ts";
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
    bash: runBash,
  };
}

export type SandboxApi = ReturnType<typeof createApi>;

/**
 * Human and model readable description of the sandbox API.
 *
 * This lives next to the implementation so the two cannot drift: the `code`
 * tool's description is built from this string.
 */
export const API_DOC = `Inside the sandbox, an object named \`tools\` is available. All paths are relative to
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
  tools.bash(command, { cwd?, timeout? })
      -> { code, output, timedOut, cwd, ms, argv }

\`bash\` runs ONE command with no shell. Chaining, pipes, redirection, globbing, and
variable expansion are rejected, because a shell is never invoked. Compose here
instead: call \`tools.bash\` in a loop, use \`tools.glob\` for globbing, and pass
\`cwd\` rather than using \`cd\`. stdin is unavailable.`;
