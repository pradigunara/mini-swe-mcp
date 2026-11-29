#!/usr/bin/env bun
/**
 * tinyswe-mcp entry point.
 *
 * Written as TypeScript with a bun shebang on purpose: `bunx` runs it directly,
 * so there is no build step and no compiled artifact to keep in sync.
 */
import { main } from "./server.ts";

main().catch((error: unknown) => {
  console.error("tinyswe-mcp failed to start:", error);
  process.exit(1);
});
