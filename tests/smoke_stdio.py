"""End-to-end smoke test: spawn the server over stdio and call real tools."""
import asyncio
import os

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

ROOT = os.environ.get("SMOKE_ROOT", "/tmp/mcpws")


async def main() -> None:
    params = StdioServerParameters(
        command="uv", args=["run", "mini-swe-mcp"], env=os.environ | {"MINI_SWE_MCP_ROOT": ROOT}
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
