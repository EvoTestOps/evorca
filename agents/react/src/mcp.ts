/**
 * A client for one MCP server that the agent starts as a child process and
 * talks to over its standard input and output, with one JSON-RPC message per
 * line. It lists the server's tools and calls them. It implements only what
 * the agent uses of the Model Context Protocol: `initialize`, `tools/list`,
 * and `tools/call`.
 *
 * A call that takes longer than the timeout stops the server, and so does a
 * server that exits. The next call starts it again, without what the earlier
 * calls left in its memory.
 *
 * @module
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** One tool of an MCP server, as `tools/list` describes it. */
export type McpTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
};

/** The text that a tool call returned, and whether the call failed. */
export type ToolOutput = { readonly output: string; readonly isError: boolean };

/**
 * The tools that the agent offers the model next to bash: the server's guide
 * to them, their descriptions, and the way to call one and to stop the server.
 */
export type ToolServer = {
  readonly instructions: string;
  readonly tools: readonly McpTool[];
  readonly call: (name: string, input: unknown) => Promise<ToolOutput>;
  readonly close: () => void;
};

/** How to start an MCP server, and how long one call may take. */
export type McpCommand = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
};

type Pending = {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
};

type Connection = {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pending: Map<number, Pending>;
  nextId: number;
  stderr: string;
  closed: boolean;
};

const protocolVersion = "2025-06-18";
const stderrChars = 2_000;

/**
 * Starts the server and returns its tools.
 *
 * @throws Error if the server does not start, or does not answer `initialize`
 * and `tools/list` within the timeout.
 */
export async function startMcpServer(options: McpCommand): Promise<ToolServer> {
  let connection = await connect(options);
  const { instructions, tools } = await describe(connection, options.timeoutMs);
  return {
    instructions,
    tools,
    call: async (name, input) => {
      let restarted = "";
      if (connection.closed) {
        try {
          connection = await connect(options);
          await describe(connection, options.timeoutMs);
        } catch (error) {
          return {
            output: `The tool server did not start again: ${message(error)}`,
            isError: true,
          };
        }
        restarted =
          "The tool server was restarted before this call. What earlier calls loaded into its memory is lost.\n\n";
      }
      try {
        const result = await request(
          connection,
          "tools/call",
          { name, arguments: input },
          options.timeoutMs,
        );
        const { output, isError } = readToolResult(result);
        return { output: restarted + output, isError };
      } catch (error) {
        return { output: restarted + message(error), isError: true };
      }
    },
    close: () => stop(connection, "The tool server was closed."),
  };
}

function connect(options: McpCommand): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const connection: Connection = {
      child,
      pending: new Map(),
      nextId: 1,
      stderr: "",
      closed: false,
    };
    child.once("error", (error) => {
      stop(connection, `The tool server did not start: ${error.message}`);
      reject(error);
    });
    child.once("spawn", () => resolve(connection));
    child.once("exit", (code, signal) =>
      stop(
        connection,
        `The tool server stopped (${signal ?? `exit code ${code}`}). ${connection.stderr.trim()}`.trim(),
      ),
    );
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer) => {
      connection.stderr = (connection.stderr + chunk.toString("utf8")).slice(-stderrChars);
    });
    createInterface({ input: child.stdout }).on("line", (line) => receive(connection, line));
  });
}

function receive(connection: Connection, line: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  const { id, method } = parsed;
  if (typeof method === "string") {
    // The agent offers the server nothing, so it refuses whatever the server asks of it.
    if (id !== undefined) {
      write(connection, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      });
    }
    return;
  }
  if (typeof id !== "number") return;
  const waiting = connection.pending.get(id);
  if (waiting === undefined) return;
  connection.pending.delete(id);
  if (isRecord(parsed.error)) {
    waiting.reject(
      new Error(`The tool server answered with an error: ${String(parsed.error.message)}`),
    );
  } else {
    waiting.resolve(parsed.result);
  }
}

function write(connection: Connection, body: Readonly<Record<string, unknown>>): void {
  if (!connection.closed) connection.child.stdin.write(`${JSON.stringify(body)}\n`);
}

function request(
  connection: Connection,
  method: string,
  params: Readonly<Record<string, unknown>>,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (connection.closed) {
      reject(new Error("The tool server is not running."));
      return;
    }
    const id = connection.nextId++;
    const timer = setTimeout(() => {
      stop(
        connection,
        `The call took longer than ${timeoutMs / 1000} seconds, so the tool server was stopped. The next call starts it again, without what earlier calls loaded into its memory.`,
      );
    }, timeoutMs);
    connection.pending.set(id, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    write(connection, { jsonrpc: "2.0", id, method, params });
  });
}

function stop(connection: Connection, reason: string): void {
  if (connection.closed) return;
  connection.closed = true;
  connection.child.kill("SIGKILL");
  for (const waiting of connection.pending.values()) waiting.reject(new Error(reason));
  connection.pending.clear();
}

async function describe(
  connection: Connection,
  timeoutMs: number,
): Promise<{ instructions: string; tools: readonly McpTool[] }> {
  const initialized = await request(
    connection,
    "initialize",
    { protocolVersion, capabilities: {}, clientInfo: { name: "evorca", version: "0.0.0" } },
    timeoutMs,
  );
  write(connection, { jsonrpc: "2.0", method: "notifications/initialized" });
  const listed = await request(connection, "tools/list", {}, timeoutMs);
  const instructions =
    isRecord(initialized) && typeof initialized.instructions === "string"
      ? initialized.instructions
      : "";
  const entries = isRecord(listed) && Array.isArray(listed.tools) ? listed.tools : [];
  const tools = entries.flatMap((entry: unknown): McpTool[] =>
    isRecord(entry) && typeof entry.name === "string" && isRecord(entry.inputSchema)
      ? [
          {
            name: entry.name,
            description: typeof entry.description === "string" ? entry.description : "",
            inputSchema: entry.inputSchema,
          },
        ]
      : [],
  );
  return { instructions, tools };
}

function readToolResult(result: unknown): ToolOutput {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    return { output: "The tool returned no content.", isError: true };
  }
  const parts = result.content.map((part: unknown) =>
    isRecord(part) && part.type === "text" && typeof part.text === "string"
      ? part.text
      : `[${isRecord(part) && typeof part.type === "string" ? part.type : "unknown"} content left out]`,
  );
  return { output: parts.join("\n"), isError: result.isError === true };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
