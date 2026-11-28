"""End-to-end smoke test: spawn the server over stdio and call real tools.

Defaults to the dev entry point (`uv run mini-swe-mcp`). To test an installed
binary instead, override the command:

    SMOKE_COMMAND=mini-swe-mcp uv run python tests/smoke_stdio.py
"""

import asyncio
import os
import shlex

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

ROOT = os.environ.get("SMOKE_ROOT", "/tmp/mcpws")


async def main() -> None:
    command = os.environ.get("SMOKE_COMMAND", "uv run mini-swe-mcp")
    argv = shlex.split(command)
    params = StdioServerParameters(
        command=argv[0],
        args=argv[1:],
        env=os.environ | {"MINI_SWE_MCP_ROOT": ROOT},
    )
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            print("TOOLS:", [t.name for t in tools.tools])
            for name, args in [
                ("bash", {"command": "echo over-stdio && pwd"}),
                ("read_file", {"path": "notes.txt", "limit": 2}),
                ("bash", {"command": "sudo id"}),
                ("bash", {"command": "ls", "cwd": "/etc"}),
            ]:
                res = await session.call_tool(name, args)
                print(f"\n[{name} {args}]\n{res.content[0].text}")


asyncio.run(main())
