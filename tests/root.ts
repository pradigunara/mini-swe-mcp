/**
 * Root resolution tests.
 *
 * An MCP client or proxy chooses the server's cwd, so this verifies the
 * documented order: explicit env, then git root above cwd, then cwd.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

/** Start the server briefly and capture the root it reports on stderr. */
async function reportedRoot(cwd: string, env: Record<string, string | undefined>): Promise<string> {
  const proc = Bun.spawn({
    cmd: ["bun", "run", CLI],
    cwd,
    env: { ...process.env, ...env } as Record<string, string>,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const text = await new Response(proc.stderr).text();
  proc.kill("SIGKILL");
  return text.trim();
}

const base = "/tmp/mcp-root-test";
rmSync(base, { recursive: true, force: true });
mkdirSync(`${base}/repo/src/deep`, { recursive: true });
mkdirSync(`${base}/plain`, { recursive: true });
mkdirSync(`${base}/repo/.git`, { recursive: true });
writeFileSync(`${base}/repo/.git/HEAD`, "ref: refs/heads/main\n");

console.log("\n== root resolution ==");

const explicit = await reportedRoot(`${base}/plain`, { MINI_SWE_MCP_ROOT: `${base}/plain` });
check(
  "explicit MINI_SWE_MCP_ROOT wins",
  explicit.includes(`${base}/plain`) && explicit.includes("from MINI_SWE_MCP_ROOT"),
  explicit,
);

const fromGit = await reportedRoot(`${base}/repo/src/deep`, { MINI_SWE_MCP_ROOT: undefined });
check(
  "falls back to git root above cwd",
  fromGit.includes(`${base}/repo`) && fromGit.includes("git root"),
  fromGit,
);

const fromCwd = await reportedRoot(`${base}/plain`, { MINI_SWE_MCP_ROOT: undefined });
check("falls back to cwd with no git", fromCwd.includes(`${base}/plain`) && fromCwd.includes("from cwd"), fromCwd);

console.log("\n== refusing a vacuous root ==");

const fromRoot = await reportedRoot("/", { MINI_SWE_MCP_ROOT: undefined });
check("refuses filesystem root", fromRoot.includes("refusing to use /"), fromRoot);

const fromHome = await reportedRoot(process.env.HOME ?? "/", { MINI_SWE_MCP_ROOT: undefined });
check("refuses home directory", fromHome.includes("refusing to use"), fromHome);

const explicitRoot = await reportedRoot("/", { MINI_SWE_MCP_ROOT: `${base}/plain` });
check("explicit root is still honoured from anywhere", explicitRoot.includes(`${base}/plain`), explicitRoot);

rmSync(base, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "ROOT TESTS PASSED" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
