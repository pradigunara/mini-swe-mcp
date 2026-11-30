/**
 * Instruction discovery tests.
 *
 * The module resolves the workspace root at import time, so each case runs in a
 * child process with TINYSWE_MCP_ROOT pointed at a scratch tree. That keeps the
 * cases independent: a shared process would freeze the first root it saw.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

const CLI_ROOT = new URL("..", import.meta.url).pathname;
const BASE = "/tmp/mcp-instructions-test";
let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

/** Run a snippet inside the module's own process, with the root already set. */
async function inWorkspace(root: string, env: Record<string, string>, snippet: string): Promise<string> {
  const proc = Bun.spawn({
    cmd: ["bun", "-e", snippet],
    cwd: CLI_ROOT,
    env: { ...process.env, TINYSWE_MCP_ROOT: root, ...env } as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) throw new Error(`child failed: ${err}`);
  return out.trim();
}

rmSync(BASE, { recursive: true, force: true });
mkdirSync(`${BASE}/repo-a/src`, { recursive: true });
mkdirSync(`${BASE}/repo-b`, { recursive: true });
mkdirSync(`${BASE}/empty`, { recursive: true });
writeFileSync(`${BASE}/AGENTS.md`, "# Root\nUse pnpm.\n");
writeFileSync(`${BASE}/repo-a/AGENTS.md`, "# Repo A\nUse Drizzle.\n");
writeFileSync(`${BASE}/repo-b/AGENTS.md`, "# Repo B\nUse uv.\n");

console.log("\n== init collects personal, root, and nested ==");

const initOut = await inWorkspace(
  BASE,
  { HOME: BASE },
  `import { renderInit } from "./src/instructions.ts";
   console.log(JSON.stringify(await renderInit()));`,
);
const init = JSON.parse(initOut) as { text: string; paths: string[] };
check("includes the root file", init.text.includes("Use pnpm."), init.text.slice(0, 200));
check("reports the delivered paths", init.paths.some((p) => p.endsWith("/AGENTS.md")));
// Nested files belong to discovery, which delivers them when a call touches that
// tree. Listing them here would spend tokens on every session for directories the
// agent may never open.
check("does not list nested files", !init.text.includes("repo-a/AGENTS.md"), init.text.slice(0, 400));
check("does not inline nested content", !init.text.includes("Use Drizzle."), init.text.slice(0, 400));
// The briefing saves the exploratory listing a session would otherwise start with.
check("lists the workspace", init.text.includes("# Workspace") && init.text.includes("repo-a/"), init.text.slice(0, 600));
check("marks repositories", init.text.includes("(git)"), init.text.slice(0, 600));
check("reports git status", init.text.includes("# Git status"), init.text.slice(0, 800));

console.log("\n== discovery walks up from the touched directory ==");

const discoverOut = await inWorkspace(
  BASE,
  { HOME: BASE },
  `import { discoverInstructions } from "./src/instructions.ts";
   const found = discoverInstructions("repo-a/src", new Set());
   console.log(JSON.stringify(found));`,
);
const found = JSON.parse(discoverOut) as { blocks: string[]; paths: string[] };
check("delivers the repo file", found.blocks.join("").includes("Use Drizzle."), discoverOut);
check("delivers the root file too", found.blocks.join("").includes("Use pnpm."));
check("orders most specific first", found.blocks[0]?.includes("Use Drizzle.") === true);

console.log("\n== a file already delivered is not repeated ==");

const repeatOut = await inWorkspace(
  BASE,
  { HOME: BASE },
  `import { discoverInstructions } from "./src/instructions.ts";
   const first = discoverInstructions("repo-a/src", new Set());
   const known = new Set(first.paths);
   const second = discoverInstructions("repo-a/src", known);
   console.log(JSON.stringify({ second }));`,
);
const second = JSON.parse(repeatOut).second as { blocks: string[] };
check("second pass is empty", second.blocks.length === 0, repeatOut);

console.log("\n== a different tree still delivers its own file ==");

const otherOut = await inWorkspace(
  BASE,
  { HOME: BASE },
  `import { discoverInstructions } from "./src/instructions.ts";
   const a = discoverInstructions("repo-a", new Set());
   const b = discoverInstructions("repo-b", new Set(a.paths));
   console.log(JSON.stringify(b));`,
);
const other = JSON.parse(otherOut) as { blocks: string[] };
check("repo-b file arrives", other.blocks.join("").includes("Use uv."), otherOut);
check("root file is not repeated", !other.blocks.join("").includes("Use pnpm."));

console.log("\n== the budget is spent on the closest file first ==");

const budgetOut = await inWorkspace(
  BASE,
  { HOME: BASE },
  `import { discoverInstructions } from "./src/instructions.ts";
   const found = discoverInstructions("repo-a", new Set(), 14);
   console.log(JSON.stringify(found));`,
);
const budgeted = JSON.parse(budgetOut) as { blocks: string[] };
check("keeps the closest file", budgeted.blocks[0]?.includes("# Repo A") === true, budgetOut);
check("marks it truncated", budgeted.blocks[0]?.includes('truncated="true"') === true, budgetOut);
check("drops the rest", budgeted.blocks.length === 1, budgetOut);

console.log("\n== a root outside the workspace is refused ==");

const escapeOut = await inWorkspace(
  BASE,
  { HOME: BASE },
  `import { discoverInstructions } from "./src/instructions.ts";
   const found = discoverInstructions("/etc", new Set());
   console.log(JSON.stringify(found));`,
);
check("returns nothing for an outside path", (JSON.parse(escapeOut) as { blocks: string[] }).blocks.length === 0);

rmSync(BASE, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "INSTRUCTION TESTS PASSED" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
