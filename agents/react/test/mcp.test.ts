import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startMcpServer, type ToolServer } from "../src/mcp.ts";

const fixture = fileURLToPath(new URL("fixtures/mcp-server.mjs", import.meta.url));
const servers: ToolServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function start(timeoutMs = 5_000, command = process.execPath): Promise<ToolServer> {
  const server = await startMcpServer({
    command,
    args: [fixture],
    cwd: process.cwd(),
    env: process.env,
    timeoutMs,
  });
  servers.push(server);
  return server;
}

describe("the MCP client", () => {
  it("reads the server's guide and its tools", async () => {
    const server = await start();

    expect(server.instructions).toBe("Count first.");
    expect(server.tools).toEqual([
      { name: "count", description: "Adds one.", inputSchema: { type: "object", properties: {} } },
      { name: "hang", description: "", inputSchema: { type: "object" } },
    ]);
  });

  it("calls a tool with its input, and the server keeps its memory between calls", async () => {
    const server = await start();

    expect(await server.call("count", { by: 2 })).toEqual({
      output: "count 1, by 2",
      isError: false,
    });
    expect(await server.call("count", {})).toEqual({ output: "count 2, by 1", isError: false });
  });

  it("returns a tool's own error, and names content that is not text", async () => {
    const server = await start();

    expect(await server.call("fail", {})).toEqual({
      output: "no such folder\n[image content left out]",
      isError: true,
    });
    expect(await server.call("missing", {})).toEqual({
      output: "The tool server answered with an error: Unknown tool: missing",
      isError: true,
    });
  });

  it("stops a server whose call takes too long, and starts it again for the next call", async () => {
    const server = await start(300);
    await server.call("count", {});

    const late = await server.call("hang", {});
    const next = await server.call("count", {});

    expect(late.isError).toBe(true);
    expect(late.output).toContain("longer than 0.3 seconds");
    expect(next.isError).toBe(false);
    expect(next.output).toContain("The tool server was restarted before this call.");
    expect(next.output).toContain("count 1, by 1");
  });

  it("reports a server that exits during a call with what it wrote to stderr", async () => {
    const server = await start();

    const result = await server.call("exit", {});

    expect(result).toEqual({
      output: "The tool server stopped (exit code 3). out of memory",
      isError: true,
    });
  });

  it("fails to start when the command does not exist", async () => {
    await expect(start(5_000, "/no/such/command")).rejects.toThrow("ENOENT");
  });
});
