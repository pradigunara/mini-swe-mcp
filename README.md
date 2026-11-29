# tinyswe-mcp

An MCP server that gives an **external** agent a sandboxed shell, file tools, and skills on this machine.

This is not a wrapper around the mini-SWE-agent loop. mini-SWE-agent works because it needs almost
nothing but bash; this server exposes that same capability to a client such as Claude Desktop or
Cursor, so the client's model does the reasoning and this process does the work.

One tool:

| Tool | Purpose |
| --- | --- |
| `skill` | Discover and load reusable instruction sets from `~/.agents/skills`. |
| `code` | Run JavaScript with `run`, `readFile`, `writeFile`, `editFile`, `listDir`, `glob`, and `grep` in scope. |

There is deliberately no separate command tool. A `run` tool was removed in `v0.2.3`: its schema cost
about 195 tokens in `tools/list`, which a client sends on every request, to save about 5 output tokens
per command and 18ms of worker startup. Break-even was roughly 39 commands per turn, so the arithmetic
did not support it. `run("git status")` is one line inside `code`, and `run` is bound as a bare global
so it needs no prefix.

`skill` is a second tool because discovery needs to be visible before the model knows to look. Its
trimmed schema costs about 300 tokens per request, which is the price of discoverability. The skill
catalogue itself is delivered once in the server's `instructions` rather than in the description.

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
bunx github:pradigunara/tinyswe-mcp#v0.5.1
```

The suffix accepts a tag, a commit SHA, or a branch name:

| Specifier | Behaviour |
| --- | --- |
| `#v0.5.1` | Release tag. Re-resolves when the tag in the specifier changes. **Use this.** |
| `#17105f8` | Exact commit, same idea, stricter. |
| `#main` | Resolved once, then cached. Goes stale after new commits. |
| *(none)* | Same as `#main`, and the most likely to be stale. |

`--force` and `--no-cache` did not refresh a stale `github:` spec in testing, because the
spec-to-commit mapping is cached outside the package cache. Changing the specifier is the reliable
way to move forward, which is another reason to pin.

To upgrade, change the tag or SHA to the new release. List tags:

```bash
git ls-remote --tags https://github.com/pradigunara/tinyswe-mcp
```

The server prints `tinyswe-mcp v<version> (from <root source>)` on startup, so a stale cache is
visible rather than silent.

`bunx` runs the TypeScript entry point directly, so there is no build step and no compiled artifact.
Nothing is published to npm; `github:` is the distribution channel.

## Client configuration

### How the workspace root is chosen

The root decides which paths are reachable, so it matters more than any other setting. It is
resolved in this order:

1. **`TINYSWE_MCP_ROOT`**, if set. Always wins, and is never second-guessed.
2. **The nearest real git root above the current directory**, if the server was started inside a
   repository. A `.git` directory without a `HEAD` does not count, so a stray empty `.git` in a temp
   directory cannot silently widen the workspace.
3. **The current directory**, otherwise.

MCP clients and proxies choose the server's cwd, not you, so step 3 is a fallback rather than a
design. If the server would end up using `/` or your home directory, it **refuses to start**, because
"paths cannot escape the root" is meaningless when the root is everything. Set the variable instead.

For the same reason, `TINYSWE_MCP_ROOT` is the recommended way to configure this. The protocol-native
alternative, MCP `roots`, is deprecated as of protocol version `2026-07-28` (SEP-2577) and is not
forwarded by simple stdio proxies, so configuration is the documented replacement.

### Claude Desktop / Cursor (direct stdio)

```json
{
  "mcpServers": {
    "tinyswe": {
      "command": "bunx",
      "args": ["github:pradigunara/tinyswe-mcp#v0.5.1"],
      "env": { "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project" }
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
    "tinyswe": {
      "command": "bunx",
      "args": ["github:pradigunara/tinyswe-mcp#v0.5.1"],
      "env": { "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project" }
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

### Narration

The server tells the model to narrate with **one short sentence before each tool call, ending in an
ellipsis and a space**. This exists because of how a tool call is rendered: it appears as a collapsed
chip, not as prose. On a remote client such as Gemini web, a model that called tools silently showed
the user an empty answer that then jumped to the finished result.

The rule lives in two places on purpose. The server `instructions` carry it once per session, and
the `code` tool description repeats it in one sentence because a tool description is resent on every
request, so it survives a long session where the opening instructions have scrolled far back.

**The separator is a trailing ellipsis, and it was arrived at by failing three times.** The failures
are worth recording, because each one looked correct in the instructions and was wrong on screen:

| Asked for | What the user saw |
| --- | --- |
| Lines with a blank line after each | `Reading the changelog.Inspecting the commits` |
| A Markdown bullet list | `...across its codebase.- Read the shop, buy, cooldown...` |
| Sentences ending in a full stop | Correct, but the steps stopped reading as steps |

The client joins consecutive text blocks with **no separator at all**: it deletes newlines and keeps
everything else. A bullet marker is a character, so it survives and lands mid-sentence, which is
worse than no marker at all.

An ellipsis wins on three counts:

- **It survives the join**, because it is a character, not whitespace.
- **It reads as progress.** Joined blocks give
  `Reading the shop... Checking the drop pool... Reading claim-card.ts...`, which is what the user
  wants to see, not a run-on paragraph.
- **It has no lookalike.** An em dash was the obvious alternative, but a model that substitutes a
  plain hyphen for it reproduces the original bug exactly. There is no ASCII stand-in for `...`.

The instruction states the rule positively and stops there. Listing what not to do (no bullets, no
dashes) was tried and removed: it costs tokens, and the positive form already produces the right
output.

Instructions are advisory. A model can still skip the narration, and a client can still choose not
to render text that arrives in the same turn as a tool call. If the UI stays quiet, that is the
client's rendering, not the server.

### Activity events for a viewer

Set `TINYSWE_EVENT_LOG` to a file path and every tool call inside `code` appends one JSON line:

```json
{"t":"op","tool":"grep","target":"TODO","ms":8,"ok":true,"detail":"25 hits"}
{"t":"op","tool":"run","target":"bun test","ms":1300,"ok":true,"detail":"exit 0"}
```

This exists because a `code` call is one MCP request. From outside, a call that read twelve files
and ran a test suite looks identical to one that returned a constant. The events make the work
inside visible, which is what lets a supervising UI show what the agent is doing.

Design constraints, each deliberate:

- **Off by default.** No path, no writes, no cost beyond one null check per call.
- **A file, never stdout or stderr.** This process speaks MCP over stdio; a stray line on either
  stream would corrupt the protocol. A file also survives a crash, which is when it is most useful.
- **Best-effort.** An unwritable path disables the sink permanently rather than failing the tool.
- **One line per call, with a short outcome.** `25 hits`, `+1.2k b`, `exit 0`. A JSON blob per event
  would be precise and unreadable; the viewer needs a column, not a document.
- **Targets are capped at 90 characters** so one long path cannot dominate a log line.

The gateway sets this variable when it runs under `tinyswe-remote launch`, which renders the events
in a live view. Nothing depends on it: without a viewer, the log is simply not written.

### Timeouts, and how to run a slow test suite

There are two timeouts, and the inner one can never outlive the outer:

| Layer | Default | Ceiling | Set by |
| --- | --- | --- | --- |
| `code` call, the outer envelope | 120s | 600s | `TINYSWE_MCP_TIMEOUT` / `TINYSWE_MCP_MAX_TIMEOUT` |
| One `run` command, the inner | 120s | 600s | the same, or `run(cmd, {timeout})` |

They share a default and a ceiling on purpose. When they did not, a `run` that asked for 300s was
still killed by a `code` call capped at 60s, with no hint why.

A `run` is clamped to the time left in the call, so raising only one layer does nothing. For a test
suite that takes minutes, raise both, or set the environment variable once in the client config:

```js
// per call
return await run("bun run test", { timeout: 600 });
// code({ timeout: 600, code: '...' })  <- the outer call needs the larger budget too
```

```json
"env": {
  "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project",
  "TINYSWE_MCP_TIMEOUT": "600",
  "TINYSWE_MCP_MAX_TIMEOUT": "900"
}
```

A timed-out `run` returns normally with `timedOut: true` and exit code 137, so you can branch on it.
The command's process group is killed, so a backgrounded child is not left behind. When the outer
`code` budget is exhausted instead, the result is a `TIMEOUT` error naming the setting to raise.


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

Structured results from `code` are **compact JSON**, inside one frame. There is no second encoding to
choose between, so the output shape is predictable.

Pretty-printed JSON is never used. It is the most expensive option and the indentation buys a model
nothing, so dropping it alone accounts for much of the saving. A scalar result is not encoded at all:
a string comes back verbatim inside the frame, labelled `format="text"`.

JSON repeats every key on every row, so a grep result of 100 hits writes `"file"`, `"line"`, and
`"text"` 100 times. A uniform array of flat objects is therefore written as a header plus rows:

```js
// returned
[{ file: "src/a.ts", line: 1, text: "alpha" }, { file: "src/b.ts", line: 2, text: "beta" }, ...]
// encoded
{"fields":["file","line","text"],"rows":[["src/a.ts",1,"alpha"],["src/b.ts",2,"beta"],...]}
```

Each row is in `fields` order, and the shape is still valid JSON, so `JSON.parse` reads it. To get the
original array back, zip `fields` with each row. This is the saving TOON provided, without a second
format.

The compaction is applied only when it actually helps. An array needs at least four rows, at least
two fields, identical key sets on every row, and primitive values only. It is also kept only when the
encoded table is shorter than the plain array, which is measured per array rather than assumed.

Earlier versions chose between TOON and compact JSON per result, keeping whichever was shorter:

```
[3]{file,line,text}:
  src/a.ts,1,alpha
  src/b.ts,2,beta
  src/c.ts,3,gamma
```

That saved up to 39% on a large `grep`, but it cost a second format a client had to know about, and it
lost on irregular data anyway. Removing it and compacting uniform arrays instead recovers most of the
saving: measured on this repository, the four sample queries below went from 105% larger than TOON
with plain JSON to 69% larger, while every result stays `JSON.parse`-able.

### Every result is framed in XML

A `code` result is always one `<code_return>` element, whatever it returns. The opening tag carries
the call metadata and the encoding, so the result needs no header line of its own:

```
<code_return ok="true" ms="16" format="json">
{"fields":["path","startLine","content","totalLines"],"rows":[["lucia/commands/general/help-data.ts",1,"$ref::@@1",383],["lucia/types/storage/profile.ts",1,"$ref::@@2",206]]}
</code_return>

<ref id="@@1">

1	// Admin commands intentionally have no category here: they live behind
2	// /adminhelp (commands/admin/adminhelp.ts)
</ref>
```

`format` is `json` for structured data or `text` for a string. `timed_out="true"` appears when the run
was killed. Failures use the same frame, with the error message as the body.

The frame is not decoration. A bare `--- @@1 ---` line cannot say where a block *ends*, and file
content can contain that line verbatim. Reading this project's own README forged a delimiter, so a
reader saw two blocks where only one existed. An explicit closing tag fixes it.

A newline inside a JSON string is escaped as `\n`. That costs two characters instead of one and makes
the reader parse `\n` instead of seeing a line break. So any string of 200 characters or more that
contains a newline is replaced with a reference and appended as a `<ref>` block.

Measured on a 120-line read of a real file: 5,839 characters became 4,921, a 15.7% saving. Most of it
came from the line numbering rather than the escaping.

**The reference is written `$ref::@@1` inside the JSON body**, while the tag holds the bare id
(`<ref id="@@1">`). The prefix is what makes it unmistakable: inside a JSON string a bare `@@1` reads
as data, so a caller could not tell a reference from a value that merely looks like one. The doubled
`@` then covers the residual case where real text contains the prefix.

Two cases fall back rather than risk an ambiguous result:

| If the result contains | Then |
| --- | --- |
| A literal `$ref::@@N` string | Lifting is skipped; the escaped encoding is used. |
| `<ref>` in the text | Lifting is skipped, so a block cannot be forged. |

One case cannot be framed at all: a value containing `</code_return>`, because JSON does not escape
`<`. That result is returned bare rather than silently truncated, which is the one exception to the
always-framed rule.

Two related decisions:

- **Line numbers carry no width padding.** `1\t` instead of `     1\t` saves 5 characters per line,
  which was the largest single waste in a `readFile` result. `startLine` already tells the reader
  where the numbering begins.
- **ANSI colour is stripped from command output.** A model cannot use colour, so an SGR sequence is
  pure noise: five characters per coloured token. Non-TTY output usually has none, but a tool that
  honours `--color=always` does. On a coloured compiler log this removed 35% of the bytes.

## Skills

The `skill` tool reads skill directories from `~/.agents/skills` (override with
`TINYSWE_MCP_SKILLS`). A skill is a directory containing `SKILL.md` with YAML frontmatter, plus
optional `references/`, `scripts/`, and `assets/`.

```
skill: list                              -> names, descriptions, hidden flag
skill: load    name: small-prs           -> full SKILL.md body, verbatim
skill: file    name: split, path: references/preflight.md
skill: run     name: tmux, path: scripts/find-sessions.sh, args: []
```

This is progressive disclosure, which the numbers make necessary:

| What | Size | When |
| --- | --- | --- |
| Skill catalogue in server `instructions` | 6,127 chars (~1,532 tokens) | once per session |
| Discovery via `skill({action:"list"})` | 5,688 chars (~1,422 tokens) | only when called |
| All SKILL.md bodies | 114,698 chars (~28,675 tokens) | never sent wholesale |
| The `skill` tool schema | 1,202 chars (~300 tokens) | every request |

**The skill list arrives at startup, not on request.** It goes in the server's `instructions`, which
the MCP `initialize` response carries once per session. That is the key distinction: a tool description
is resent on every request, so putting ~1,400 tokens of catalogue there would cost it on every turn,
while `instructions` costs it once.

One consequence worth knowing: the list is a snapshot. A skill added mid-session appears only after
calling `skill({action:"list"})`, which re-reads the directory.

Note the SDK detail that makes this work: `instructions` is the **second** argument to `McpServer`.
Passing it inside the server-info object is silently ignored, and the catalogue would never be sent.

```ts
new McpServer({ name: "tinyswe-mcp", version: VERSION }, { instructions: buildInstructions() });
```

**The directory name is the identifier.** `list` reports each skill by its directory name, because that
is what `load` resolves. If a `SKILL.md` declares a different frontmatter `name`, it is reported as
`alias` and is not addressable. This guarantees the invariant that everything listed can be loaded: a
skill whose frontmatter name differs from its directory, or whose directory name is not a valid
identifier, would otherwise be advertised and then rejected.

**Hidden skills are listed.** Half of a typical set carries `disable-model-invocation: true`. That flag
assumes a harness with slash-command completion; an MCP client has no such UI, so hiding the skill
would make it unreachable rather than merely unlisted. Every skill appears, with `hidden: true` marking
the ones meant to be requested by name. Pass `includeHidden: false` to get the old filtering.

**One broken skill cannot hide the rest.** Each entry is scanned in isolation. An unreadable
`SKILL.md`, an unreadable subdirectory, or an invalid directory name is skipped with a note on stderr
rather than failing the whole catalogue.

Files reachable only through a symlinked *subdirectory* are omitted from `files[]`. Following them
would allow a cycle (`a -> .`) and could escape the skill directory, so symlinks inside a skill are
neither followed nor listed.

**Frontmatter handling.** `name`, `description`, and `disable-model-invocation` are parsed into fields;
other keys (`license`, `allowed-tools`, `metadata`, ...) are returned in `load`'s `meta`. The body is
returned verbatim, including its own frontmatter block. Descriptions are collapsed to one line and
clipped to 400 characters, so a YAML literal block cannot break the line-oriented catalogue.

Two details that matter for real skill sets:

- `list` reads only the first 64 KB of each `SKILL.md`, because frontmatter is tiny. A 5 MB skill costs
  17 ms to list, not a 5 MB read on every startup.
- When frontmatter YAML is malformed, the skill still loads. The `---` delimiters are stripped anyway,
  so a broken description does not leak the raw block into the body the model reads. An unquoted `: `
  inside a description is the common cause.

### What the skill tool can do

| Action | Capability |
| --- | --- |
| `list`, `load`, `file` | Read-only, confined to the skill directory |
| `run` | Executes a script from that skill's `scripts/` directory only |

Containment is structural, not a denylist:

- A skill name must be a single path component matching `[A-Za-z0-9._-]+`, so `../x` and `/etc` never
  reach the filesystem.
- The skill directory is resolved with `realpath` once and every later check compares against that
  resolved path. This is what makes a **symlinked skill directory** work: `list`, `load`, `file`, and
  `run` all agree, because none of them compares a resolved path against an unresolved one.
- `file` resolves the path and rejects anything outside the skill directory, including symlinks that
  point out of it.
- `load` applies the same rule to `SKILL.md` itself. A skill shipped from a git repo could contain
  `SKILL.md` as a symlink to `/etc/passwd`; that is rejected rather than read into context.
- `run` requires the script to be inside `scripts/` *after* resolving symlinks, so
  `scripts/link-out -> /bin/sh` is refused.
- `run` executes the script through its shebang interpreter with the script path as an argument, so an
  argument like `"$(id)"` arrives literally. A shebang containing `-c` or `--command` is **rejected**,
  because it would turn the script path into a shell command string and undo the no-shell design. A
  script without a shebang and without an exec bit is refused. CRLF shebangs and
  `#!/usr/bin/env -S bash -e` both work, and are covered by tests.

A shebang that names a shell, such as `#!/usr/bin/env bash`, is allowed: the script's own contents are
the program, which is the skill author's choice. What is refused is passing that path as a `-c`
argument, which would make the path itself executable syntax.

**`run` executes third-party code.** A skill is as trusted as its source. Reading is safe; running is
not. If you would not run the script by hand, do not expose the skill.

## Security model

Read this before pointing it at a directory you care about.

**What holds, and is verifiable:**

- **No shell is ever invoked.** `run` tokenizes the command and spawns the argv directly. There is
  no quoting, no `$()`, no backticks, no `\` escaping, so the entire class of shell-injection bypass
  does not apply. This is why the guard is an exact `argv[0]` check instead of a regex over a
  command string.
- **Forbidden programs are refused by exact name**: `sudo`, `doas`, `su`, `mkfs`, `fdisk`, `dd of=/dev/...`,
  `shutdown`, and shells/interpreters (`sh`, `bash`, `env`, `xargs`, `find -exec`) that would restore chaining.
- **Path arguments cannot escape `TINYSWE_MCP_ROOT`.** `../` traversal and symlinks pointing outside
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
`TINYSWE_MCP_ROOT` at the mount path. That is the only measure here that constrains a determined caller.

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
git clone https://github.com/pradigunara/tinyswe-mcp
cd tinyswe-mcp
bun install
bun run src/cli.ts          # run over stdio
bun run typecheck
bun run tests/unit.ts       # behavioral tests, no MCP transport
bun run tests/smoke.ts      # end to end over stdio
```

`tests/serialize.ts` covers the encoding choice, including that irregular nesting falls back to JSON.
`tests/skills.ts` covers skill discovery, folded YAML, hidden-skill filtering, and containment (name
traversal, `..` escapes, symlinks out of a skill, a symlinked `SKILL.md`, scripts outside `scripts/`, a
symlinked script, a `-c` shebang, and a non-expanded argument). It also asserts that **every listed
skill loads**, which is the invariant the catalogue depends on. `tests/unit.ts` covers the argv tokenizer, every rejection path, path confinement, the file
tools, and the sandbox (including that a runaway loop is killed and that host access from the worker is
possible by design). `tests/root.ts` covers root resolution, including the refusal to start with a root
of `/` or your home directory. `tests/smoke.ts` spawns the real server and drives it as an MCP client.

## Layout

| Path | Role |
| --- | --- |
| `src/cli.ts` | Entry point with a `bun` shebang, so `bunx` needs no build. |
| `src/server.ts` | MCP wiring: one `registerTool` call. |
| `src/command.ts` | Tokenizer, argv validation, shell-free execution. |
| `src/tools.ts` | `readFile`, `writeFile`, `editFile`, `listDir`, `glob`, `grep`. |
| `src/workspace.ts` | Root resolution, path confinement, `ToolError`. |
| `src/sandbox.ts` | Worker lifecycle, timeout, result formatting. |
| `src/serialize.ts` | Compact JSON in a `<code_return>` frame, uniform arrays compacted to `{fields, rows}`, multi-line text lifted into `<ref>` blocks. |
| `src/skills.ts` | Skill discovery, frontmatter parsing, contained reads, script execution. |
| `src/sandbox-worker.ts` | Runs caller code with the tool API in scope. |
| `src/api.ts` | The sandbox API plus the doc string the model reads, kept together so they cannot drift. |

## Notes

- `v0.1.0` is the original Python implementation (`uv tool install git+...`), kept as a tag for
  reference. It exposed 7 tools and executed bash through a shell with a regex denylist.
- `v0.2.2` added per-result encoding selection (TOON or compact JSON).
- `v0.2.3` removed the top-level `run` tool. Its schema cost ~195 tokens in `tools/list` on every
  request to save ~5 output tokens per command, so `code` is now the only tool. `run()` remains
  available as a bare global inside the sandbox.
- `v0.3.0` added the `skill` tool, reading `~/.agents/skills` with progressive disclosure.
- `v0.3.1` fixed the bugs a review found in `v0.3.0`: symlinked skill directories, a symlinked
  `SKILL.md` readable from outside the skill, a symlinked script escaping `scripts/`, `list`
  advertising names that `load` rejected, and one unreadable skill hiding the whole catalogue. Pin
  `v0.3.1` or later; do not pin `v0.3.0`.
- `v0.3.2` cut the token cost of large results: multi-line text is lifted out of the encoding instead
  of escaped, line numbers lost their width padding, and ANSI colour is stripped from command output.
  Also fixed the reported version, which still said `0.3.0` in `v0.3.1`.
- `v0.3.3` frames results in XML (`<code_return format="...">`, `<ref id="...">`) and fixes a
  delimiter forgery found in `v0.3.2`: reading a file that contained `--- @@1 ---` produced two block
  labels where only one block existed.
- `v0.3.4` frames every result, not just large ones, and moves `ok`, `ms`, and `timed_out` onto the
  opening tag.
- `v0.3.5` dropped TOON: structured results are compact JSON only, a uniform array of flat objects is
  compacted to `{"fields":[...],"rows":[[...]]}`, and a lifted reference is written `$ref::@@1` in the
  body so it cannot be mistaken for data. Pin `v0.3.5` or later.
- `v0.3.6` made timeouts configurable (`TINYSWE_MCP_TIMEOUT`, `TINYSWE_MCP_MAX_TIMEOUT`) and made
  the `code` and `run` layers agree, so a `run` is no longer silently capped by a smaller `code`
  budget. Pin `v0.3.6` or later.
- `v0.4.0` renamed the project from `mini-swe-mcp` to `tinyswe-mcp`. The package name, binary,
  server name, and every environment variable changed (`MINI_SWE_MCP_*` became `TINYSWE_MCP_*`), and
  the repository moved to `github.com/pradigunara/tinyswe-mcp`. The tool names, the `<code_return>`
  wire format, and the `~/.agents/skills` convention are unchanged, so only the launch specifier and
  the environment variables need updating.
- `v0.4.1` tells the model to narrate. A tool call renders as a collapsed chip, so on a remote client
  a run of silent calls looked like an empty answer that jumped straight to the result. The server
  instructions now require one line of plain text before each call, and the `code` description
  repeats it because that description is resent on every request.
- `v0.4.2` requires a blank line after each narration line. Without it the client concatenated
  consecutive updates into one run-on paragraph, so the steps were visible but unreadable.
- `v0.5.0` adds an optional activity log: with `TINYSWE_EVENT_LOG` set, every tool call inside `code`
  appends a compact JSON line with its duration and outcome. This is what lets a supervising UI show
  the work inside a `code` call, which is otherwise a single opaque MCP request. It also changes the
  narration rule from "one line with a blank line after it" to a Markdown bullet list, because the
  blank line did not survive the client's concatenation of text blocks.
- `v0.5.1` changes the narration separator to a trailing ellipsis. The bullet list survived as a
  character and was joined mid-sentence, giving `...across its codebase.- Read the shop...`. The
  client removes newlines and keeps everything else, so the separator has to be a character that
  reads as progress and has no ASCII lookalike a model might substitute.
- The MCP TypeScript SDK v2 is `@modelcontextprotocol/server` (2.4.x) with `McpServer` and
  `registerTool`. v1 examples that import `@modelcontextprotocol/sdk` will not apply.
