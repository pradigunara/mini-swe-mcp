"""Verify the exact command line clients paste into their MCP config works."""
import asyncio, os
from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

async def main():
    params = StdioServerParameters(
        command="uv",
        args=["run", "--directory", "/home/adiguna/projects/mini-swe-mcp", "mini-swe-mcp"],
        env=os.environ | {"MINI_SWE_MCP_ROOT": "/tmp/mcpws"},
    )
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            print("TOOLS:", [t.name for t in tools.tools])
            res = await session.call_tool("bash", {"command": "echo client-cmd-ok"})
            print(res.content[0].text)

asyncio.run(main())
