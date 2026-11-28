# mini-swe-mcp

An MCP server that gives an **external** agent a sandboxed shell and file tools on this machine, through
a single tool that runs JavaScript.

This is not a wrapper around the mini-SWE-agent loop. mini-SWE-agent works because it needs almost
nothing but bash; this server exposes that same capability to a client such as Claude Desktop or
Cursor, so the client's model does the reasoning and this process does the work.

One tool:

| Tool | Purpose |
| --- | --- |
| `code` | Run JavaScript with `run`, `readFile`, `writeFile`, `editFile`, `listDir`, `glob`, and `grep` in scope. |

There is deliberately no second tool. A separate `run` tool was removed in `v0.2.3`: its schema cost
about 195 tokens in `tools/list`, which a client sends on every request, to save about 5 output tokens
per command and 18ms of worker startup. Break-even was roughly 39 commands per turn, so the arithmetic
did not support it. `run("git status")` is one line inside `code`, and `run` is bound as a bare global
so it needs no prefix.

The command runner is called `run`, not `bash`, on purpose. It never invokes a shell, so a name
promising shell features would be a trap: a model would reach for `ls | head` and lose a turn. The
name matches the behaviour.

Because no shell is involved, quoting tricks have no meaning: there is no `$()`, no backticks, no `\`
escaping to bypass a check. Composition happens in JavaScript, where loops, conditionals, and
structured error handling live. Tool failures throw errors carrying a `code`, so sandbox code branches
on `e.code === "AMBIGUOUS_MATCH"` instead of matching prose.

## Install

Requires [Bun](https://bun.sh) 1.2 or newer.

Pin a release tag or commit. A bare `github:` spec is resolved once and then cached, so it will keep
running the commit it first saw even after you push:

```bash
bunx github:pradigunara/mini-swe-mcp#v0.2.2
```

The suffix accepts a tag, a commit SHA, or a branch name:

| Specifier | Behaviour |
| --- | --- |
| `#v0.2.2` | Release tag. Re-resolves when the tag in the specifier changes. **Use this.** |
| `#17105f8` | Exact commit, same idea, stricter. |
| `#main` | Resolved once, then cached. Goes stale after new commits. |
| *(none)* | Same as `#main`, and the most likely to be stale. |

`--force` and `--no-cache` did not refresh a stale `github:` spec in testing, because the
spec-to-commit mapping is cached outside the package cache. Changing the specifier is the reliable
way to move forward, which is another reason to pin.

To upgrade, change the tag or SHA to the new release. List tags:

```bash
git ls-remote --tags https://github.com/pradigunara/mini-swe-mcp
```

The server prints `mini-swe-mcp v<version> (from <root source>)` on startup, so a stale cache is
visible rather than silent.

`bunx` runs the TypeScript entry point directly, so there is no build step and no compiled artifact.
Nothing is published to npm; `github:` is the distribution channel.

## Client configuration

### How the workspace root is chosen

The root decides which paths are reachable, so it matters more than any other setting. It is
resolved in this order:

1. **`MINI_SWE_MCP_ROOT`**, if set. Always wins, and is never second-guessed.
2. **The nearest real git root above the current directory**, if the server was started inside a
   repository. A `.git` directory without a `HEAD` does not count, so a stray empty `.git` in a temp
   directory cannot silently widen the workspace.
3. **The current directory**, otherwise.

MCP clients and proxies choose the server's cwd, not you, so step 3 is a fallback rather than a
design. If the server would end up using `/` or your home directory, it **refuses to start**, because
"paths cannot escape the root" is meaningless when the root is everything. Set the variable instead.

For the same reason, `MINI_SWE_MCP_ROOT` is the recommended way to configure this. The protocol-native
alternative, MCP `roots`, is deprecated as of protocol version `2026-07-28` (SEP-2577) and is not
forwarded by simple stdio proxies, so configuration is the documented replacement.

### Claude Desktop / Cursor (direct stdio)

```json
{
  "mcpServers": {
    "mini-swe": {
      "command": "bunx",
      "args": ["github:pradigunara/mini-swe-mcp#v0.2.2"],
      "env": { "MINI_SWE_MCP_ROOT": "/home/adiguna/projects/my-project" }
    }
  }
}
```

Cursor (`.cursor/mcp.json`) uses the same `mcpServers` shape. `bunx` caches the package after the
first run, so startup is fast on subsequent launches.

### mcp-superassistant-proxy (stdio to SSE)

When you front this server with a proxy that re-exports it over SSE, the proxy sets the child
process's cwd and environment. Pass the root through `env` in the proxy's `config.json`:

```json
{
  "mcpServers": {
    "mini-swe": {
      "command": "bunx",
      "args": ["github:pradigunara/mini-swe-mcp#v0.2.2"],
      "env": { "MINI_SWE_MCP_ROOT": "/home/adiguna/projects/my-project" }
    }
  }
}
```

```bash
npx -y @srbhptl39/mcp-superassistant-proxy@latest --config ./config.json --outputTransport sse
```

Then read the SSE security section below before you use it. The proxy converts a local-only server
into a network endpoint, which is a different threat model.

## Usage

`run` takes one program and its arguments, and `run` is bound as a bare global inside `code`:

```js
return (await run("ls -la")).output;
```

A trivial command costs one line. These are rejected, with an error that names the operator:

```
await run("ls | head")        -> BAD_ARGUMENT (found: |)
await run("cd sub && make")   -> BAD_ARGUMENT (found: &)
await run("echo x > out.txt") -> BAD_ARGUMENT (found: >)
await run("ls *.txt")         -> BAD_ARGUMENT (found: *)
```

Replace them with the right call rather than working around the restriction:

| Instead of | Use |
| --- | --- |
| `cd sub && make` | `run("make", { cwd: "sub" })` |
| `ls \| head` | `tools.listDir(".").entries.slice(0, 10)` |
| `echo x > f` | `tools.writeFile("f", "x")` |
| `ls *.txt` | `tools.glob("**/*.txt")` |
| `grep -r pat` | `tools.grep("pat")` |

Failures throw, so they can be handled rather than parsed:

```js
try {
  return await run("git status");
} catch (e) {
  return { failed: e.code };   // BLOCKED, BAD_ARGUMENT, ESCAPES_ROOT, ...
}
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

### Output encoding

Results from `code` are encoded to cost as few tokens as possible. Two encodings are produced and the
shorter one wins; the block is labelled `result toon`, `result json`, or plain `result` for a string.

Pretty-printed JSON is never used. It is the most expensive option and the indentation buys a model
nothing, so dropping it alone accounts for much of the saving.

TOON (`@toon-format/toon`) hoists object keys into a single header, which pays off on uniform arrays:

```
[3]{file,line,text}:
  src/a.ts,1,alpha
  src/b.ts,2,beta
  src/c.ts,3,gamma
```

Measured on this repository, comparing v0.2.1 output to the current encoding:

| Result | Items | Before | After | Encoding | Saved |
| --- | --- | --- | --- | --- | --- |
| `grep("export ", {path:"src"})` | 40 | 4787 | 2902 | toon | 39% |
| `grep("const ", {path:"src"})` | 105 | 12766 | 7831 | toon | 39% |
| `glob("**/*.ts")` | 15 | 301 | 229 | toon | 24% |
| `listDir(".")` | — | 921 | 537 | json | 42% |
| **total** | | **18775** | **11499** | | **39%** |

TOON is not a blanket win, which is why the choice is measured rather than assumed. On irregular or
deeply nested data it is *larger* than compact JSON, because its indentation costs more than braces:

```js
return { a: { b: { c: [1, 2, { d: 3 }] } }, e: null };
// compact json: 40 chars   toon: 58 chars   -> json chosen
```

Scalars are returned untouched: a string result is not wrapped or encoded.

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

### If you put an SSE proxy in front of it

This server is stdio only. A proxy such as `mcp-superassistant-proxy` exposes it over SSE so a browser
extension can reach it, and that turns a local process into a **network endpoint with no
authentication**. Verified against `@srbhptl39/mcp-superassistant-proxy` 0.1.9:

- It binds `localhost` by default, which keeps it off the LAN. Keep it that way; do not pass `--host 0.0.0.0`.
- **CORS is enabled for all origins (`*`) by default.** Any web page you visit can therefore call your
  tools from JavaScript. There is no token check.
- A cross-origin `tools/call` from `Origin: https://evil.example` returned
  `{"content":[{"type":"text","text":"exit_code=0 cwd=. ms=4\nadiguna"}]}`. That is a command executed
  on this machine, triggered by a foreign origin.

If you run the proxy, constrain it:

```bash
npx -y @srbhptl39/mcp-superassistant-proxy@latest \
  --config ./config.json \
  --outputTransport sse \
  --host localhost \
  --cors "http://localhost:3000"
```

Replace the origin with the one your client actually uses, and stop the proxy when you are done. The
proxy has no auth of its own, so origin restriction is the only control available at that layer.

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

`tests/serialize.ts` covers the encoding choice, including that irregular nesting falls back to JSON.
`tests/unit.ts` covers the argv tokenizer, every rejection path, path confinement, the file tools, and
the sandbox (including that a runaway loop is killed and that host access from the worker is possible
by design). `tests/root.ts` covers root resolution, including the refusal to start with a root of `/`
or your home directory. `tests/smoke.ts` spawns the real server and drives it as an MCP client.

## Layout

| Path | Role |
| --- | --- |
| `src/cli.ts` | Entry point with a `bun` shebang, so `bunx` needs no build. |
| `src/server.ts` | MCP wiring: one `registerTool` call. |
| `src/command.ts` | Tokenizer, argv validation, shell-free execution. |
| `src/tools.ts` | `readFile`, `writeFile`, `editFile`, `listDir`, `glob`, `grep`. |
| `src/workspace.ts` | Root resolution, path confinement, `ToolError`. |
| `src/sandbox.ts` | Worker lifecycle, timeout, result formatting. |
| `src/serialize.ts` | Picks TOON or compact JSON per result, whichever is shorter. |
| `src/sandbox-worker.ts` | Runs caller code with the tool API in scope. |
| `src/api.ts` | The sandbox API plus the doc string the model reads, kept together so they cannot drift. |

## Notes

- `v0.1.0` is the original Python implementation (`uv tool install git+...`), kept as a tag for
  reference. It exposed 7 tools and executed bash through a shell with a regex denylist.
- `v0.2.2` added per-result encoding selection (TOON or compact JSON).
- `v0.2.3` removed the top-level `run` tool. Its schema cost ~195 tokens in `tools/list` on every
  request to save ~5 output tokens per command, so `code` is now the only tool. `run()` remains
  available as a bare global inside the sandbox.
- The MCP TypeScript SDK v2 is `@modelcontextprotocol/server` (2.4.x) with `McpServer` and
  `registerTool`. v1 examples that import `@modelcontextprotocol/sdk` will not apply.
