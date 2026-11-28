/**
 * End-to-end smoke test: spawn the server over stdio as a real MCP client.
 *
 *   bun run tests/smoke.ts
 *   SMOKE_COMMAND=mini-swe-mcp bun run tests/smoke.ts   # test an installed binary
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT = "/tmp/mcpws-smoke";
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });
writeFileSync(`${ROOT}/notes.txt`, "alpha\nbeta\n");
symlinkSync("/etc/passwd", `${ROOT}/escape_link`);

const [command, ...args] = (process.env.SMOKE_COMMAND ?? "bun run src/cli.ts").split(" ");

const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: command!,
    args,
    env: { ...process.env, MINI_SWE_MCP_ROOT: ROOT } as Record<string, string>,
    stderr: "inherit",
  }),
);

const { tools } = await client.listTools();
console.log("TOOLS:", tools.map((t) => t.name).join(", "));

async function call(name: string, toolArgs: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: toolArgs });
  const text = (result.content as Array<{ type: string; text?: string }>)
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
  console.log(`\n[${name}] ${JSON.stringify(toolArgs)}\n${text}`);
  return text;
}

await call("bash", { command: "echo over-stdio" });
await call("bash", { command: "sudo id" });
await call("bash", { command: "ls | head" });
await call("code", {
  code: `
  const files = tools.glob("**/*.txt");
  const out = [];
  for (const f of files) out.push({ f, head: tools.readFile(f, { limit: 1 }).content.trim() });
  return out;
`,
});
await call("code", { code: `try { tools.readFile("../../etc/passwd"); } catch (e) { return e.code; }` });

await client.close();
rmSync(ROOT, { recursive: true, force: true });
console.log("\nSMOKE PASSED");
