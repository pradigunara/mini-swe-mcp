import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

import pkg from "../package.json" with { type: "json" };

import { API_DOC } from "./api.ts";
import { formatRun } from "./command.ts";
import { DEFAULT_CODE_TIMEOUT, MAX_CODE_TIMEOUT, formatCodeResult, runCode } from "./sandbox.ts";
import { renderResult } from "./serialize.ts";
import { listSkills, loadSkill, readSkillFile, runSkillScript } from "./skills.ts";
import { ToolError, assertUsableRoot, rootSource, workspaceRoot } from "./workspace.ts";

/** Single source of truth: the version in package.json. */
export const VERSION: string = pkg.version;

function errorText(error: unknown): string {
  if (error instanceof ToolError) return `${error.code}: ${error.message}`;
  const err = error as { message?: string; stack?: string };
  return `ERROR: ${err?.message ?? String(error)}`;
}

const SKILL_DESCRIPTION =
  "Reusable instruction sets (skills) from disk: a directory with SKILL.md plus optional " +
  "references/, scripts/, and assets/.\n" +
  "The full skill list is in this server's instructions. Load the matching skill and read its " +
  "SKILL.md before acting; skills encode this user's preferred workflow, so follow them instead " +
  "of improvising.\n" +
  "Actions: list (refresh the list, including skills added since startup), load (full SKILL.md for " +
  "one skill), file (read one file inside a skill), run (execute a script from its scripts/ dir).\n" +
  "Every skill is listed, including ones marked disable-model-invocation (shown as hidden); " +
  "use those only when the user asks for them by name.";

/**
 * Server instructions, delivered once in the `initialize` response.
 *
 * The skill list belongs here rather than in a tool description: `instructions`
 * is sent once per session, while a tool description is resent on every request.
 * Putting ~1,400 tokens of skill catalogue in the description would cost that on
 * every turn; here it costs it once.
 *
 * The narration rule is here for a different reason. A tool call is rendered as
 * a chip, not as prose, so a client that shows only assistant text renders a
 * silent sequence of calls as an empty answer that then jumps to the finished
 * result. The model has to be told to write, because nothing in the tool result
 * prompts it to.
 *
 * A missing or unreadable skills directory must not stop the server from
 * starting, so failures degrade to a note.
 */
function buildInstructions(): string {
  const base =
    "This server exposes `skill` for reusable instruction sets and `code` for running JavaScript " +
    "with shell and file tools in scope. Prefer `code` for anything multi-step.\n\n" +
    "Speak before you act. Narrate with a Markdown bullet list: write one bullet, starting with " +
    '"- ", before each tool call, saying what you are about to do and why. Keep adding to the ' +
    "same list as you work, one bullet per step, so the user can follow along. A bullet list " +
    "gives each step its own line, which plain sentences do not. Tool calls appear as collapsed " +
    "chips, so a silent run of them shows the user nothing until the answer appears. When the " +
    "work is done, summarise what changed and how it was verified, again as a bullet list.";

  let skills: ReturnType<typeof listSkills>;
  try {
    skills = listSkills();
  } catch (error) {
    return `${base}\n\nSkills unavailable: ${errorText(error)}`;
  }

  if (!skills.length) return `${base}\n\nNo skills found.`;

  const lines = skills.map((s) => {
    const flag = s.hidden ? " [hidden: use only when asked by name]" : "";
    return `- ${s.name}${flag}: ${s.description}`;
  });

  return (
    `${base}\n\n` +
    `Available skills (${skills.length}). Load the one that matches the task with ` +
    `skill({action:"load", name}).\n\n${lines.join("\n")}`
  );
}

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "tinyswe-mcp", version: VERSION },
    { instructions: buildInstructions() },
  );

  server.registerTool(
    "skill",
    {
      description: SKILL_DESCRIPTION,
      inputSchema: z.object({
        action: z.enum(["list", "load", "file", "run"]),
        name: z.string().optional().describe("Skill name"),
        path: z.string().optional().describe("File in the skill, or scripts/x.py for run"),
        args: z.array(z.string()).optional().describe("Script arguments, not shell-interpreted"),
        includeHidden: z
          .boolean()
          .optional()
          .describe("list: set false to omit disable-model-invocation skills (default true)"),
      }),
    },
    async ({ action, name, path: filePath, args, includeHidden }) => {
      try {
        switch (action) {
          case "list": {
            const skills = listSkills({ includeHidden });
            if (!skills.length) {
              return { content: [{ type: "text", text: "no skills found" }] };
            }
            const rendered = renderResult(
              skills.map((s) => ({ name: s.name, description: s.description, hidden: s.hidden })),
            );
            return { content: [{ type: "text", text: `${skills.length} skill(s)\n${rendered.text}` }] };
          }
          case "load": {
            if (!name) throw new ToolError("BAD_ARGUMENT", "load requires a skill name");
            const skill = loadSkill(name);
            const header = `# ${skill.name}\n\n${skill.description}`;
            const files = skill.files.length ? `\n\nFiles in this skill:\n${skill.files.join("\n")}` : "";
            return { content: [{ type: "text", text: `${header}${files}\n\n---\n\n${skill.body}` }] };
          }
          case "file": {
            if (!name) throw new ToolError("BAD_ARGUMENT", "file requires a skill name");
            if (!filePath) throw new ToolError("BAD_ARGUMENT", "file requires a path");
            const file = readSkillFile(name, filePath);
            return { content: [{ type: "text", text: `# ${name}/${file.path}\n\n${file.content}` }] };
          }
          case "run": {
            if (!name) throw new ToolError("BAD_ARGUMENT", "run requires a skill name");
            if (!filePath) throw new ToolError("BAD_ARGUMENT", "run requires a script path");
            const result = await runSkillScript(name, filePath, { args });
            return { content: [{ type: "text", text: formatRun(result) }] };
          }
        }
      } catch (error) {
        return { content: [{ type: "text", text: errorText(error) }] };
      }
    },
  );

  server.registerTool(
    "code",
    {
      description:
        "Run JavaScript with the workspace tool API in scope: file reads and writes, edits, " +
        "globbing, grep, and single commands. Loops, conditionals, and composition all work. " +
        "Tool failures throw errors with a `code`, so you can catch and branch. Return a value " +
        "to get it back. Every result comes back in one frame: " +
        '<code_return ok="true" ms="16" format="json">...</code_return>, where format is json ' +
        "for structured data or text for a string. A uniform array of flat objects is written as " +
        '{"fields":["a","b"],"rows":[[1,2],[3,4]]} to avoid repeating the keys on every row; ' +
        "each row is in `fields` order. Text of 200+ characters with newlines is moved out: the " +
        'field holds a `$ref::@@1` reference and a `<ref id="@@1">` block follows the frame. ' +
        "`console.log` output is captured.\n\n" +
        API_DOC +
        "\n\nNarrate as a Markdown bullet list: one \"- \" bullet before each call saying what you " +
        "are about to do. A bullet list gives each step its own line, so updates stay readable. " +
        "The call itself is shown as a chip, so unspoken work is invisible to the user.",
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
  console.error(`tinyswe-mcp v${VERSION}: workspace root ${workspaceRoot()} (from ${rootSource})`);
}
