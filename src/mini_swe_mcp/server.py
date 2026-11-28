#!/usr/bin/env python3
"""mini-swe-mcp: expose a sandboxed shell and file tools over MCP (stdio).

This is the inverse of wrapping an agent. mini-SWE-agent is powerful because it
needs nothing but bash; this server hands that same capability to an *external*
agent (Claude Desktop, Cursor, etc.) by exposing the environment as MCP tools.

Security model, stated plainly:

  * Path arguments are resolved and must stay inside MINI_SWE_MCP_ROOT. Symlinks
    that point outside the root are rejected because resolve() follows them.
  * The bash tool runs with cwd inside the root, but a shell can still `cd`
    elsewhere. FORBIDDEN_PATTERNS is a speed bump, not a jail: a determined
    caller can obfuscate around a regex. For real isolation, run this server
    inside a container with only the workspace mounted.
"""

from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import sys
from itertools import islice
from pathlib import Path

from mcp.server.mcpserver import MCPServer

# --- configuration -----------------------------------------------------------

ROOT = Path(os.environ.get("MINI_SWE_MCP_ROOT") or os.getcwd()).resolve()
MAX_OUTPUT = 30_000
MAX_READ_LINES = 2_000
MAX_LIST_ENTRIES = 500
DEFAULT_TIMEOUT = 120
MAX_TIMEOUT = 600

# Advisory guard. Targets catastrophic commands, not ordinary cleanup, so an
# agent can still `rm -rf build/` when that is the right thing to do.
FORBIDDEN_PATTERNS: list[tuple[str, str]] = [
    (r"\brm\s+(-[^\s]+\s+)*/(\s|$)", "recursive delete of /"),
    (r"\brm\s+(-[^\s]+\s+)*(~|\$HOME)/?(\s|$)", "recursive delete of home"),
    (r"\bsudo\b", "privilege escalation"),
    (r"\b(mkfs|mke2fs|fdisk|parted|wipefs)\b", "filesystem or partition modification"),
    (r"\bdd\b[^|;&]*\bof=/dev/", "raw disk write"),
    (r">\s*/dev/(sd|nvme|hd|vd)", "raw disk write"),
    (r":\(\)\s*\{.*\};\s*:", "fork bomb"),
    (r"\b(shutdown|reboot|poweroff|halt|init\s+0)\b", "system power state"),
    (r"\bchmod\s+(-[^\s]+\s+)*777\s+/(\s|$)", "world-writable root"),
    (r"\bchown\s+(-[^\s]+\s+)*[^\s]+\s+/(\s|$)", "root ownership change"),
]

mcp = MCPServer(
    name="mini-swe-mcp",
    version="0.1.0",
    instructions=(
        "Tools operate on a single workspace root. All paths are relative to it "
        "unless absolute and inside it. Use bash for anything the dedicated "
        "tools do not cover; prefer read_file/edit_file over sed for edits."
    ),
)


# --- helpers -----------------------------------------------------------------


def _resolve(path: str) -> Path:
    """Resolve a path and require it to stay inside ROOT."""
    candidate = Path(path)
    if not candidate.is_absolute():
        candidate = ROOT / candidate
    resolved = candidate.resolve()
    if resolved != ROOT and not resolved.is_relative_to(ROOT):
        raise ValueError(f"path escapes workspace root {ROOT}: {path}")
    return resolved


def _rel(path: Path) -> str:
    return "." if path == ROOT else str(path.relative_to(ROOT))


def _clip(text: str, limit: int = MAX_OUTPUT) -> str:
    if len(text) <= limit:
        return text
    half = limit // 2
    elided = len(text) - limit
    return f"{text[:half]}\n\n... [{elided} chars elided] ...\n\n{text[-half:]}"


def _clamp_timeout(timeout: int) -> int:
    return max(1, min(int(timeout), MAX_TIMEOUT))


def _blocked(command: str) -> str | None:
    for pattern, reason in FORBIDDEN_PATTERNS:
        if re.search(pattern, command):
            return f"BLOCKED ({reason}). Command not executed: {command}"
    return None


def _kill_group(process: subprocess.Popen) -> None:
    if os.name == "posix":
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        except ProcessLookupError:
            pass
    else:
        process.kill()


def _run(command: str, cwd: Path, timeout: int) -> tuple[int, str, str]:
    """Run a shell command. Returns (returncode, output, exception_info).

    stdin is /dev/null on purpose: under stdio transport the parent's stdin is
    the JSON-RPC pipe, and a command that reads it would corrupt the protocol.
    """
    process = subprocess.Popen(
        command,
        shell=True,
        text=True,
        cwd=str(cwd),
        env=os.environ.copy(),
        encoding="utf-8",
        errors="replace",
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=os.name == "posix",
    )
    try:
        output, _ = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_group(process)
        output, _ = process.communicate()
        return -1, output or "", f"timed out after {timeout}s; process group killed"
    return process.returncode, output or "", ""


def _is_binary(path: Path, sniff: int = 8192) -> bool:
    try:
        with path.open("rb") as handle:
            return b"\x00" in handle.read(sniff)
    except OSError:
        return False


# --- tools -------------------------------------------------------------------


@mcp.tool()
def bash(command: str, cwd: str = ".", timeout: int = DEFAULT_TIMEOUT) -> str:
    """Execute a bash command on the host and return its combined output.

    Each call runs in a fresh subshell, so `cd` and exported variables do not
    persist. Chain them instead: `cd sub && make`. stdin is not available.

    Args:
        command: The shell command to run.
        cwd: Working directory, relative to the workspace root.
        timeout: Seconds before the whole process group is killed (max 600).
    """
    try:
        workdir = _resolve(cwd)
    except ValueError as exc:
        return f"ERROR: {exc}"
    if not workdir.is_dir():
        return f"ERROR: cwd is not a directory: {cwd}"

    if reason := _blocked(command):
        return reason

    limit = _clamp_timeout(timeout)
    returncode, output, exception = _run(command, workdir, limit)

    header = f"exit_code={returncode} cwd={_rel(workdir)}"
    if exception:
        header += f" note={exception}"
    body = _clip(output.rstrip("\n")) if output.strip() else "(no output)"
    return f"{header}\n{body}"


@mcp.tool()
def read_file(path: str, offset: int = 1, limit: int = MAX_READ_LINES) -> str:
    """Read a text file with line numbers.

    Args:
        path: File path, relative to the workspace root.
        offset: First line to return, 1-based.
        limit: Maximum number of lines to return.
    """
    try:
        target = _resolve(path)
    except ValueError as exc:
        return f"ERROR: {exc}"
    if not target.is_file():
        return f"ERROR: not a file: {path}"
    if _is_binary(target):
        return f"ERROR: binary file, {target.stat().st_size} bytes: {path}"

    start = max(1, int(offset))
    count = max(1, min(int(limit), MAX_READ_LINES))
    with target.open("r", encoding="utf-8", errors="replace") as handle:
        lines = list(islice(handle, start - 1, start - 1 + count))

    if not lines:
        return f"(no lines at offset {start}; file has fewer lines)"

    numbered = "".join(f"{start + i:>6}\t{line}" for i, line in enumerate(lines))
    return _clip(numbered)


@mcp.tool()
def write_file(path: str, content: str) -> str:
    """Create or fully overwrite a file. Parent directories are created.

    Args:
        path: File path, relative to the workspace root.
        content: Full new file content.
    """
    try:
        target = _resolve(path)
    except ValueError as exc:
        return f"ERROR: {exc}"
    if target.is_dir():
        return f"ERROR: path is a directory: {path}"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return f"wrote {len(content.encode('utf-8'))} bytes to {_rel(target)}"


@mcp.tool()
def edit_file(path: str, old_string: str, new_string: str, replace_all: bool = False) -> str:
    """Replace an exact string in a file.

    old_string must appear exactly once unless replace_all is true. Include
    surrounding context to make it unique. This fails loudly rather than
    guessing, so a stale match cannot silently corrupt the file.

    Args:
        path: File path, relative to the workspace root.
        old_string: Exact text to find, including indentation.
        new_string: Replacement text.
        replace_all: Replace every occurrence instead of requiring uniqueness.
    """
    try:
        target = _resolve(path)
    except ValueError as exc:
        return f"ERROR: {exc}"
    if not target.is_file():
        return f"ERROR: not a file: {path}"
    if old_string == new_string:
        return "ERROR: old_string and new_string are identical"

    text = target.read_text(encoding="utf-8", errors="replace")
    occurrences = text.count(old_string)
    if occurrences == 0:
        return f"ERROR: old_string not found in {path}"
    if occurrences > 1 and not replace_all:
        return (
            f"ERROR: old_string appears {occurrences} times in {path}. "
            "Add surrounding context to make it unique, or pass replace_all=true."
        )

    updated = text.replace(old_string, new_string) if replace_all else text.replace(old_string, new_string, 1)
    target.write_text(updated, encoding="utf-8")
    return f"replaced {occurrences if replace_all else 1} occurrence(s) in {_rel(target)}"


@mcp.tool()
def list_dir(path: str = ".") -> str:
    """List a directory, directories first.

    Args:
        path: Directory path, relative to the workspace root.
    """
    try:
        target = _resolve(path)
    except ValueError as exc:
        return f"ERROR: {exc}"
    if not target.is_dir():
        return f"ERROR: not a directory: {path}"

    entries = sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
    if not entries:
        return f"{_rel(target)} is empty"
    if len(entries) > MAX_LIST_ENTRIES:
        entries = entries[:MAX_LIST_ENTRIES]

    rows = []
    for entry in entries:
        try:
            if entry.is_dir():
                rows.append(f"  {entry.name}/")
            else:
                rows.append(f"  {entry.name}  ({entry.stat().st_size} bytes)")
        except OSError:
            rows.append(f"  {entry.name}  (unreadable)")
    return f"{_rel(target)}:\n" + "\n".join(rows)


@mcp.tool()
def glob_files(pattern: str, path: str = ".") -> str:
    """Find files by glob pattern, e.g. `**/*.py` or `src/**/test_*.ts`.

    Args:
        pattern: Glob pattern, interpreted relative to path.
        path: Directory to search from, relative to the workspace root.
    """
    try:
        base = _resolve(path)
    except ValueError as exc:
        return f"ERROR: {exc}"
    if not base.is_dir():
        return f"ERROR: not a directory: {path}"

    matches = sorted(str(p.relative_to(ROOT)) for p in base.glob(pattern) if p.is_file())
    if not matches:
        return f"no files matched {pattern!r} under {_rel(base)}"
    total = len(matches)
    shown = matches[:MAX_LIST_ENTRIES]
    body = "\n".join(shown)
    if total > len(shown):
        body += f"\n... and {total - len(shown)} more"
    return f"{total} match(es):\n{body}"


@mcp.tool()
def grep(
    pattern: str,
    path: str = ".",
    glob: str | None = None,
    ignore_case: bool = False,
    fixed: bool = False,
) -> str:
    """Search file contents with ripgrep, falling back to Python if rg is absent.

    Args:
        pattern: Regex (or literal text when fixed is true).
        path: File or directory to search, relative to the workspace root.
        glob: Optional file filter such as `*.py`.
        ignore_case: Case-insensitive matching.
        fixed: Treat pattern as a literal string, not a regex.
    """
    try:
        base = _resolve(path)
    except ValueError as exc:
        return f"ERROR: {exc}"

    rg = shutil.which("rg")
    if rg:
        args = [rg, "--line-number", "--no-heading", "--color=never", "--max-columns=300"]
        if ignore_case:
            args.append("-i")
        if fixed:
            args.append("-F")
        if glob:
            args.extend(["--glob", glob])
        args.extend(["-e", pattern, str(base)])
        result = subprocess.run(
            args, capture_output=True, text=True, errors="replace", stdin=subprocess.DEVNULL
        )
        if result.returncode not in (0, 1):
            return f"ERROR: ripgrep failed: {result.stderr.strip()}"
        output = result.stdout.replace(f"{ROOT}/", "")
        return _clip(output.rstrip("\n")) if output.strip() else f"no matches for {pattern!r}"

    return _grep_fallback(pattern, base, glob, ignore_case, fixed)


def _grep_fallback(pattern: str, base: Path, glob: str | None, ignore_case: bool, fixed: bool) -> str:
    flags = re.IGNORECASE if ignore_case else 0
    regex = re.compile(re.escape(pattern) if fixed else pattern, flags)
    skip = {".git", "node_modules", ".venv", "__pycache__", "dist", "build"}

    files = [base] if base.is_file() else (
        p for p in base.rglob(glob or "*") if p.is_file() and not skip & set(p.parts)
    )

    hits: list[str] = []
    for file in files:
        if len(hits) >= MAX_LIST_ENTRIES:
            hits.append("... more matches not shown")
            break
        if _is_binary(file):
            continue
        try:
            for number, line in enumerate(file.open("r", encoding="utf-8", errors="replace"), 1):
                if regex.search(line):
                    hits.append(f"{file.relative_to(ROOT)}:{number}:{line.rstrip()}")
                    if len(hits) >= MAX_LIST_ENTRIES:
                        break
        except OSError:
            continue
    return _clip("\n".join(hits)) if hits else f"no matches for {pattern!r}"


def main() -> None:
    print(f"mini-swe-mcp: workspace root {ROOT}", file=sys.stderr)
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
