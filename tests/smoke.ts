/**
 * End-to-end smoke test: spawn the server over stdio as a real MCP client.
 *
 *   bun run tests/smoke.ts
 *   SMOKE_COMMAND=tinyswe-mcp bun run tests/smoke.ts   # test an installed binary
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
    env: { ...process.env, TINYSWE_MCP_ROOT: ROOT } as Record<string, string>,
    stderr: "inherit",
  }),
);

const { tools } = await client.listTools();
console.log("TOOLS:", tools.map((t) => t.name).join(", "));
const names = tools.map((t) => t.name).sort();
if (JSON.stringify(names) !== JSON.stringify(["code", "skill"])) {
  throw new Error(`expected exactly code and skill, got ${names.join(", ")}`);
}

// The skill catalogue must arrive in initialize, not require a tool call.
const instructions = client.getInstructions() ?? "";
console.log(`INSTRUCTIONS: ${instructions.length} chars`);
if (!instructions.includes("Available skills")) {
  throw new Error("instructions do not list skills");
}
if (!instructions.includes("small-prs")) {
  throw new Error("instructions are missing a known skill name");
}
// The narration rule is behavioural, so a silent removal would only show up as a
// blank UI on a remote client. Assert it stays.
if (!instructions.includes("Speak before you act")) {
  throw new Error("instructions lost the narration rule");
}
// The client joins text blocks with no separator, so the break has to be a
// character that survives the join. Two earlier attempts failed: a blank line
// was deleted, and a bullet marker survived as "...codebase.- Read the shop...".
// The rule is now a trailing ellipsis, which reads as progress and has no
// lookalike a model might substitute.
if (!instructions.includes("end it with an ellipsis")) {
  throw new Error("instructions lost the ellipsis separator rule");
}
console.log(`[instructions list skills] yes`);

async function call(name: string, toolArgs: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: toolArgs });
  const text = (result.content as Array<{ type: string; text?: string }>)
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
  console.log(`\n[${name}] ${JSON.stringify(toolArgs)}\n${text}`);
  return text;
}

// A trivial command still needs only one line, through the bare global.
await call("code", { code: `return (await run("echo over-stdio")).output.trim();` });
await call("code", { code: `try { await run("sudo id"); } catch (e) { return e.code; }` });
await call("code", { code: `try { await run("ls | head"); } catch (e) { return e.code; }` });
await call("code", {
  code: `
  const files = tools.glob("**/*.txt");
  const out = [];
  for (const f of files) out.push({ f, head: tools.readFile(f, { limit: 1 }).content.trim() });
  return out;
`,
});
await call("code", { code: `try { tools.readFile("../../etc/passwd"); } catch (e) { return e.code; }` });

// Structured results come back as compact JSON, declared on the frame's tag.
const tabular = await call("code", {
  code: `return [
  { file: "src/a.ts", line: 1, text: "alpha" },
  { file: "src/b.ts", line: 2, text: "beta" },
  { file: "src/c.ts", line: 3, text: "gamma" },
];`,
});
console.log(`\n[frames every result] ${tabular.includes("<code_return ") ? "yes" : "NO"}`);
console.log(`[declares json on the tag] ${tabular.includes('format="json"') ? "yes" : "NO"}`);
console.log(`[emits compact json] ${tabular.includes('[{"file":"src/a.ts"') ? "yes" : "NO"}`);
console.log(`[carries ok on the tag] ${/^<code_return ok="true" ms="\d+"/.test(tabular.trim()) ? "yes" : "NO"}`);

// A large result lifts multi-line text into a <ref> block.
const framed = await call("code", {
  code: `return { path: "big.txt", startLine: 1, totalLines: 200,
    content: Array.from({ length: 200 }, (_, i) => (i + 1) + "\\tline number " + (i + 1)).join("\\n") };`,
});
console.log(`[frames a large result] ${framed.includes("<code_return ") ? "yes" : "NO"}`);
console.log(`[lifts into a ref block] ${framed.includes('<ref id="@@1">') ? "yes" : "NO"}`);
console.log(`[does not escape newlines] ${framed.includes("\\n") ? "NO" : "yes"}`);

// Skills come from the real directory, which exists on this machine.
const listed = await call("skill", { action: "list" });
console.log(`\n[skill list json] ${listed.includes('"description"') ? "yes" : "NO"}`);
await call("skill", { action: "list", includeHidden: true });
await call("skill", { action: "load", name: "exa-axi" });
await call("skill", { action: "file", name: "exa-axi", path: "SKILL.md" });
await call("skill", { action: "load", name: "../../etc/passwd" });

await client.close();
rmSync(ROOT, { recursive: true, force: true });
console.log("\nSMOKE PASSED");
