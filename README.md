# mini-swe-mcp

An MCP server that gives an **external** agent a sandboxed bash shell and file tools on this machine.

This is not a wrapper around the mini-SWE-agent loop. mini-SWE-agent is effective because it needs
nothing but bash; this server exposes that same capability to a client such as Claude Desktop or
Cursor, so the client's own model does the reasoning and this process does the work.

## Tools

| Tool | Purpose |
| --- | --- |
| `bash` | Run a shell command. Fresh subshell per call, no stdin, process group killed on timeout. |
| `read_file` | Read a text file with line numbers. |
| `write_file` | Create or fully overwrite a file; parent dirs created. |
| `edit_file` | Exact-string replacement. Fails if the match is missing or ambiguous. |
| `list_dir` | List a directory, directories first. |
| `glob_files` | Find files by glob, e.g. `**/*.py`. |
| `grep` | Search contents with ripgrep, Python fallback. |

Output is capped at 30k characters per call, keeping head and tail.

## Install

Install the CLI from GitHub with `uv`:

```bash
uv tool install git+https://github.com/pradigunara/mini-swe-mcp
```

This puts `mini-swe-mcp` on your `PATH`. Verify it resolves:

```bash
which mini-swe-mcp
```

To upgrade later:

```bash
uv tool upgrade mini-swe-mcp
```

To remove it:

```bash
uv tool uninstall mini-swe-mcp
```

Requires Python 3.13+. `uv` fetches a suitable interpreter automatically.

To hack on it locally instead:

```bash
git clone https://github.com/pradigunara/mini-swe-mcp
cd mini-swe-mcp
uv sync
uv run mini-swe-mcp
```

## Client configuration

`MINI_SWE_MCP_ROOT` sets the workspace root. Every path argument must resolve inside it.

Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
`~/.config/Claude/claude_desktop_config.json` on Linux):

```json
{
  "mcpServers": {
    "mini-swe": {
      "command": "mini-swe-mcp",
      "env": { "MINI_SWE_MCP_ROOT": "/home/adiguna/projects" }
    }
  }
}
```

If `mini-swe-mcp` is not on the `PATH` your client inherits, give the absolute path instead.
`uv` installs executables to `~/.local/bin` by default; `uv tool dir --bin` prints the directory.

```json
{
  "mcpServers": {
    "mini-swe": {
      "command": "/home/adiguna/.local/bin/mini-swe-mcp",
      "env": { "MINI_SWE_MCP_ROOT": "/home/adiguna/projects" }
    }
  }
}
```

Cursor (`.cursor/mcp.json`) uses the same `mcpServers` shape.

The server speaks **stdio only**. It opens no network port, so there is no transport-level auth to
configure, and equally no way to reach it from another machine.

## Security model

Read this before pointing it at a directory you care about.

**What holds:**

- Path arguments are resolved and must stay inside `MINI_SWE_MCP_ROOT`. `../` traversal and symlinks
  that escape the root are rejected, because `Path.resolve()` follows symlinks before the check.
- Commands run with `cwd` inside the root, stdin closed, and a default 120s timeout.
- A timeout kills the whole process group, so no background children are orphaned.
- The client cannot inject shell syntax through tool arguments that are not passed to a shell;
  `grep` and `glob` build argument lists, not command strings.

**What does not hold:**

- **`bash` can leave the root.** A shell can `cd /` or address absolute paths. The root is a default,
  not a fence.
- **`FORBIDDEN_PATTERNS` is a speed bump, not a jail.** It blocks obvious catastrophes (`sudo`,
  `rm -rf /`, `mkfs`, `dd of=/dev/...`, fork bombs) but a determined or confused model can obfuscate
  around a regex. Do not treat it as a guarantee.
- **There is no per-call approval.** Every tool executes immediately, exactly like `mini --yolo`.

For real isolation, run the server in a container with only the workspace bind-mounted, and point
`MINI_SWE_MCP_ROOT` at the mount path.

## Verify

```bash
mkdir -p /tmp/mcpws && printf 'alpha\nbeta\n' > /tmp/mcpws/notes.txt
SMOKE_ROOT=/tmp/mcpws uv run python tests/smoke_stdio.py
```

Spawns the server over stdio, lists tools, and exercises a call, a blocked command, and a path escape.
To test an installed binary instead of the dev entry point:

```bash
SMOKE_COMMAND=mini-swe-mcp SMOKE_ROOT=/tmp/mcpws uv run python tests/smoke_stdio.py
```

## Notes

- Requires Python 3.13+ and `mcp>=2.3.0`. Note that MCP SDK v2 renamed `FastMCP` to `MCPServer`
  (`mcp.server.mcpserver`); v1 examples that import `mcp.server.fastmcp` will not run here.
- `grep` prefers `rg` when it is on `PATH` and falls back to a pure-Python walk that skips `.git`,
  `node_modules`, `.venv`, and binary files.
