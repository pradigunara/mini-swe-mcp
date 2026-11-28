import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

import pkg from "../package.json" with { type: "json" };

import { API_DOC } from "./api.ts";
import { DEFAULT_CODE_TIMEOUT, MAX_CODE_TIMEOUT, formatCodeResult, runCode } from "./sandbox.ts";
import { ToolError, assertUsableRoot, rootSource, workspaceRoot } from "./workspace.ts";

/** Single source of truth: the version in package.json. */
export const VERSION: string = pkg.version;

function errorText(error: unknown): string {
  if (error instanceof ToolError) return `${error.code}: ${error.message}`;
  const err = error as { message?: string; stack?: string };
  return `ERROR: ${err?.message ?? String(error)}`;
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "mini-swe-mcp", version: VERSION });

  server.registerTool(
    "code",
    {
      description:
        "Run JavaScript with the workspace tool API in scope: file reads and writes, edits, " +
        "globbing, grep, and single commands. Loops, conditionals, and composition all work. " +
        "Tool failures throw errors with a `code`, so you can catch and branch. Return a value " +
        "to get it back; structured results are encoded as TOON or JSON, whichever is smaller, " +
        "and the block is labelled with the format. `console.log` output is captured.\n\n" +
        API_DOC,
      inputSchema: z.object({
        code: z
          .string()
          .describe("JavaScript to run. Top-level await is allowed; use `return` to produce a result."),
        timeout: z
          .number()
          .int()
          .default(DEFAULT_CODE_TIMEOUT)
          .describe(`Seconds before the worker is terminated (max ${MAX_CODE_TIMEOUT})`),
      }),
    },
    async ({ code, timeout }) => {
      try {
        return { content: [{ type: "text", text: formatCodeResult(await runCode(code, timeout)) }] };
      } catch (error) {
        return { content: [{ type: "text", text: errorText(error) }] };
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  assertUsableRoot();
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error(`mini-swe-mcp v${VERSION}: workspace root ${workspaceRoot()} (from ${rootSource})`);
}
