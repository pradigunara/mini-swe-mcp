# mini-swe-mcp

An MCP server that gives an **external** agent a shell-free command tool and a JavaScript code sandbox on this machine.

This is not a wrapper around the mini-SWE-agent loop. mini-SWE-agent works because it needs almost
nothing but bash; this server exposes that same capability to a client such as Claude Desktop or
Cursor, so the client's model does the reasoning and this process does the work.

Two tools:

| Tool | Purpose |
| --- | --- |
| `run` | Run **one** command with **no shell**. Chaining, pipes, redirects, globbing, and `$VAR` are rejected. |
| `code` | Run JavaScript with the file and command tools in scope. Compose here. |

The tool is called `run`, not `bash`, on purpose. It never invokes a shell, so a name promising shell
features would be a trap: a model would reach for `ls | head` and lose a turn. The name now matches
the behaviour.

That split is the whole design. `run` cannot be tricked by shell quoting because no shell is
involved, and `code` is where loops, conditionals, and error handling live. Tool failures throw
errors carrying a `code`, so sandbox code branches on `e.code === "AMBIGUOUS_MATCH"` instead of
matching prose.

## Install

Requires [Bun](https://bun.sh) 1.2 or newer.

```bash
bunx github:pradigunara/mini-swe-mcp
```

`bunx` runs the TypeScript entry point directly, so there is no build step and no compiled artifact.
Nothing is published to npm; `github:` is the distribution channel.

## Client configuration

`MINI_SWE_MCP_ROOT` sets the workspace root. Every path argument must resolve inside it.

Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
`~/.config/Claude/claude_desktop_config.json` on Linux):

```json
{
  "mcpServers": {
    "mini-swe": {
      "command": "bunx",
      "args": ["github:pradigunara/mini-swe-mcp"],
      "env": { "MINI_SWE_MCP_ROOT": "/home/adiguna/projects" }
    }
  }
}
```

Cursor (`.cursor/mcp.json`) uses the same `mcpServers` shape. `bunx` caches the package after the
first run, so startup is fast on subsequent launches.

The server speaks **stdio only**. It opens no network port, so there is no transport auth to
configure, and no way to reach it from another machine.

## Usage

`run` takes one program and its arguments:

```
run: ls -la
run: git status
run: bun run typecheck
```

These are rejected, with an error that names the operator:

```
run: ls | head            -> BAD_ARGUMENT (found: |)
run: cd sub && make       -> BAD_ARGUMENT (found: &)
run: echo x > out.txt     -> BAD_ARGUMENT (found: >)
run: ls *.txt             -> BAD_ARGUMENT (found: *)
```

Replace them with the right call rather than working around the restriction:

| Instead of | Use |
| --- | --- |
| `cd sub && make` | `run` with `cwd: "sub"`, command `make` |
| `ls \| head` | `code` with `tools.listDir(".").entries.slice(0, 10)` |
| `echo x > f` | `code` with `tools.writeFile("f", "x")` |
| `ls *.txt` | `code` with `tools.glob("**/*.txt")` |
| `grep -r pat` | `code` with `tools.grep("pat")` |

Inside `code`, `run` is bound as a bare global, so a trivial command needs no prefix:

```js
const { output } = await run("git status");
return output;
```

A composition that would be three chained shell commands:

```js
const results = [];
for (const f of tools.glob("**/*.ts")) {
  try {
    const { content } = tools.readFile(f, { limit: 5 });
    results.push({ f, head: content.trim() });
  } catch (e) {
    results.push({ f, error: e.code });
  }
}
return results;
```

## Security model

Read this before pointing it at a directory you care about.

**What holds, and is verifiable:**

- **No shell is ever invoked.** `run` tokenizes the command and spawns the argv directly. There is
  no quoting, no `$()`, no backticks, no `\` escaping, so the entire class of shell-injection bypass
  does not apply. This is why the guard is an exact `argv[0]` check instead of a regex over a
  command string.
- **Forbidden programs are refused by exact name**: `sudo`, `doas`, `su`, `mkfs`, `fdisk`, `dd of=/dev/...`,
  `shutdown`, and shells/interpreters (`sh`, `bash`, `env`, `xargs`, `find -exec`) that would restore chaining.
- **Path arguments cannot escape `MINI_SWE_MCP_ROOT`.** `../` traversal and symlinks pointing outside
  the root are rejected, including through a symlinked parent of a not-yet-existing file.
- **stdin is closed**, so a command cannot consume the JSON-RPC pipe and corrupt the protocol.
- **Timeouts kill the process group**, so backgrounded children are not orphaned.
- **The `code` worker is terminated on timeout**, which interrupts even a tight synchronous loop.

**What does not hold:**

- **The `code` sandbox is not a security boundary.** It is a worker thread, and inside it
  `import("node:child_process")` and `import("node:fs")` both work. It exists so a runaway loop can be
  killed, not to contain a hostile caller. Do not describe it as a jail.
- **The forbidden-program list is a speed bump.** It catches confused models, and it cannot be
  obfuscated by quoting (that is the point of dropping the shell), but `code` bypasses it entirely.
- **There is no per-call approval.** Every tool executes immediately, equivalent to `mini --yolo`.

For real isolation, run the server inside a container with only the workspace bind-mounted, and point
`MINI_SWE_MCP_ROOT` at the mount path. That is the only measure here that constrains a determined caller.

## Develop

```bash
git clone https://github.com/pradigunara/mini-swe-mcp
cd mini-swe-mcp
bun install
bun run src/cli.ts          # run over stdio
bun run typecheck
bun run tests/unit.ts       # behavioral tests, no MCP transport
bun run tests/smoke.ts      # end to end over stdio
```

`tests/unit.ts` covers the argv tokenizer, every rejection path, path confinement, the file tools, and
the sandbox (including that a runaway loop is killed and that host access from the worker is possible
by design). `tests/smoke.ts` spawns the real server and drives it as an MCP client.

## Layout

| Path | Role |
| --- | --- |
| `src/cli.ts` | Entry point with a `bun` shebang, so `bunx` needs no build. |
| `src/server.ts` | MCP wiring: two `registerTool` calls. |
| `src/command.ts` | Tokenizer, argv validation, shell-free execution. |
| `src/tools.ts` | `readFile`, `writeFile`, `editFile`, `listDir`, `glob`, `grep`. |
| `src/sandbox.ts` | Worker lifecycle, timeout, result formatting. |
| `src/sandbox-worker.ts` | Runs caller code with the tool API in scope. |
| `src/api.ts` | The sandbox API plus the doc string the model reads, kept together so they cannot drift. |

## Notes

- `v0.1.0` is the original Python implementation (`uv tool install git+...`), kept as a tag for
  reference. It exposed 7 tools and executed bash through a shell with a regex denylist.
- The MCP TypeScript SDK v2 is `@modelcontextprotocol/server` (2.4.x) with `McpServer` and
  `registerTool`. v1 examples that import `@modelcontextprotocol/sdk` will not apply.
