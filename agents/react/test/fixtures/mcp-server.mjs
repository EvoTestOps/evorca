// A small MCP server for the client's tests. It keeps a counter in memory, so a test can see a restart.
import { createInterface } from "node:readline";

let count = 0;
const send = (body) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
const text = (value, isError = false) => ({ content: [{ type: "text", text: value }], isError });

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id: 99, method: "roots/list" });
    send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: {},
        serverInfo: { name: "fixture" },
        instructions: "Count first.",
      },
    });
  } else if (method === "tools/list") {
    send({
      id,
      result: {
        tools: [
          {
            name: "count",
            description: "Adds one.",
            inputSchema: { type: "object", properties: {} },
          },
          { name: "hang", inputSchema: { type: "object" } },
        ],
      },
    });
  } else if (method === "tools/call") {
    if (params.name === "count") {
      count += 1;
      send({ id, result: text(`count ${count}, by ${params.arguments.by ?? 1}`) });
    } else if (params.name === "fail") {
      send({
        id,
        result: {
          content: [
            { type: "text", text: "no such folder" },
            { type: "image", data: "" },
          ],
          isError: true,
        },
      });
    } else if (params.name === "exit") {
      process.stderr.write("out of memory\n");
      process.exit(3);
    } else if (params.name !== "hang") {
      send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
    }
  }
});
