import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMockAnthropic, type MockAnthropic } from "./mock-anthropic.js";
import { noUsage, type RequestEntry } from "./models.js";
import { startModelProxy, type ModelProxy, type ProxyOptions } from "./proxy.js";

const realKey = "sk-ant-real-key-sentinel";
const model = "claude-sonnet-5";

let mock: MockAnthropic;
let proxy: ModelProxy;
let dir: string;

async function start(options: Partial<ProxyOptions> = {}) {
  proxy = await startModelProxy({
    upstreamUrl: mock.url,
    apiKey: realKey,
    model,
    effort: "high",
    budgetUsd: 10,
    spent: noUsage,
    retry: { retries: 2, baseDelayMs: 1, maxDelayMs: 1000 },
    ...options,
  });
}

function open(budgetUsd = 2, name = "task") {
  const logPath = join(dir, `${name}.jsonl`);
  return { token: proxy.openTask({ budgetUsd, logPath }), logPath };
}

function client(token: string, maxRetries = 0) {
  return new Anthropic({ baseURL: `http://127.0.0.1:${proxy.port}`, apiKey: token, maxRetries });
}

function ask(text: object | string) {
  const content = typeof text === "string" ? text : JSON.stringify(text);
  return { model, max_tokens: 100, messages: [{ role: "user" as const, content }] };
}

async function post(token: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": token, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function entries(logPath: string): Promise<RequestEntry[]> {
  const text = await readFile(logPath, "utf8");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "evorca-proxy-"));
  mock = await startMockAnthropic();
  await start();
});

afterEach(async () => {
  await proxy.close();
  await mock.close();
});

describe("the model proxy", () => {
  it("forwards a request with the real key in place of the task's token", async () => {
    const { token, logPath } = open();
    const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 };

    const message = await client(token).messages.create(ask({ usage }));

    expect(message.usage.input_tokens).toBe(1000);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.headers).toMatchObject({ "x-api-key": realKey });
    expect(mock.requests[0]?.headers).not.toHaveProperty("authorization");
    expect(mock.requests[0]?.headers).not.toHaveProperty("x-session-affinity");
    expect(JSON.stringify(mock.requests[0])).not.toContain(token);
    expect(await proxy.closeTask(token)).toMatchObject({
      requests: 1,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadInputTokens: 5000,
      costUsd: 0.005,
    });
    expect(await entries(logPath)).toMatchObject([
      { kind: "forwarded", status: 200, error: null, costUsd: 0.005 },
    ]);
    expect(await readFile(logPath, "utf8")).not.toContain(realKey);
  });

  it.each<[string, unknown, Record<string, string>]>([
    ["streaming", { ...ask("hi"), stream: true }, {}],
    ["another model", { ...ask("hi"), model: "claude-opus-5-5" }, {}],
    ["another effort", { ...ask("hi"), output_config: { effort: "max" } }, {}],
    ["a server tool", { ...ask("hi"), tools: [{ type: "web_fetch_20250910", name: "f" }] }, {}],
    [
      "a URL source",
      {
        ...ask("hi"),
        messages: [
          {
            role: "user",
            content: [{ type: "image", source: { type: "url", url: "https://example.com/a" } }],
          },
        ],
      },
      {},
    ],
    ["MCP servers", { ...ask("hi"), mcp_servers: [] }, {}],
    ["US inference", { ...ask("hi"), inference_geo: "us" }, {}],
    ["a beta header", ask("hi"), { "anthropic-beta": "compact-2026-01-12" }],
    ["a body that is not JSON", "{", {}],
  ])("denies %s with 400 and forwards nothing", async (_, body, headers) => {
    const { token, logPath } = open();

    const response = await post(token, body, headers);

    expect(response).toMatchObject({
      status: 400,
      body: { type: "error", error: { type: "invalid_request_error" } },
    });
    expect(mock.requests).toHaveLength(0);
    expect(await proxy.closeTask(token)).toMatchObject({ requests: 0, deniedRequests: 1 });
    expect(await entries(logPath)).toMatchObject([
      { kind: "denied", status: 400, error: "invalid_request_error" },
    ]);
  });

  it("forwards custom tools, the client tools, and the run's effort", async () => {
    const { token } = open();
    const tools = [
      { name: "sql", input_schema: { type: "object" } },
      { type: "custom", name: "python", input_schema: { type: "object" } },
      { type: "bash_20250124", name: "bash" },
    ];

    const response = await post(token, { ...ask("hi"), tools, output_config: { effort: "high" } });

    expect(response.status).toBe(200);
    expect(mock.requests).toHaveLength(1);
  });

  it("denies an unknown token with 401 and another path with 404", async () => {
    const { token } = open();

    const unknown = client("evorca-unknown").messages.create(ask("hi"));
    await expect(unknown).rejects.toBeInstanceOf(Anthropic.AuthenticationError);
    const models = await fetch(`http://127.0.0.1:${proxy.port}/v1/models`, {
      headers: { "x-api-key": token },
    });
    expect(models.status).toBe(404);
    expect(mock.requests).toHaveLength(0);
  });

  it("denies with 403 evorca_budget_exhausted once the task's budget is spent, and the SDK does not retry", async () => {
    const { token } = open(0.01);
    const sdk = client(token, 2);
    const usage = { input_tokens: 3000 };
    const sixMillicents = { usage: { ...usage, output_tokens: 0 } };

    await sdk.messages.create(ask(sixMillicents));
    await sdk.messages.create(ask(sixMillicents));
    const third = await sdk.messages.create(ask(sixMillicents)).catch((error: unknown) => error);

    expect(third).toBeInstanceOf(Anthropic.PermissionDeniedError);
    expect(third).toMatchObject({ status: 403, type: "evorca_budget_exhausted" });
    expect(mock.requests).toHaveLength(2);
    expect(await proxy.closeTask(token)).toMatchObject({
      requests: 2,
      deniedRequests: 1,
      budgetExhausted: true,
      costUsd: 0.012,
    });
  });

  it("takes a task's requests one at a time, so parallel requests cannot pass its budget", async () => {
    const { token } = open(2);
    const dollar = { delayMs: 100, usage: { input_tokens: 500_000, output_tokens: 0 } };

    const responses = await Promise.all(Array.from({ length: 6 }, () => post(token, ask(dollar))));

    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 200, 403, 403, 429, 429,
    ]);
    expect(mock.requests).toHaveLength(2);
    expect(await proxy.closeTask(token)).toMatchObject({ requests: 2, costUsd: 2 });
  });

  it("forwards the body it checked, not the bytes it got", async () => {
    const { token } = open();
    const text = `{"model":"claude-opus-5-5","model":"${model}","max_tokens":10,"stream":true,"stream":false,"messages":[{"role":"user","content":"hi"}]}`;

    expect((await post(token, text)).status).toBe(200);
    expect(mock.requests[0]?.body).toEqual({ ...ask("hi"), max_tokens: 10, stream: false });
  });

  it("denies every task once the run's budget is spent, counting what the run spent before", async () => {
    await proxy.close();
    await start({ budgetUsd: 1, spent: { ...noUsage, inputTokens: 497_500, costUsd: 0.995 } });
    const first = open(2, "first");
    const second = open(2, "second");
    const costly = { usage: { input_tokens: 5000, output_tokens: 0 } };

    await client(first.token).messages.create(ask(costly));
    const denied = await post(second.token, ask(costly));

    expect(denied).toMatchObject({
      status: 403,
      body: {
        error: {
          type: "evorca_budget_exhausted",
          message: expect.stringContaining("run's budget"),
        },
      },
    });
    expect(proxy.usage().costUsd).toBe(1.005);
  });

  it.each([
    [429, "rate_limit_error"],
    [503, "api_error"],
    [529, "overloaded_error"],
  ])("retries a %i until the API answers, and counts the retries", async (status, type) => {
    const { token, logPath } = open();
    const usage = { input_tokens: 1000, output_tokens: 200 };

    const message = await client(token).messages.create(ask({ status, type, times: 2, usage }));

    expect(message.usage.input_tokens).toBe(1000);
    expect(mock.requests).toHaveLength(3);
    expect(await proxy.closeTask(token)).toMatchObject({
      requests: 3,
      upstreamErrors: 2,
      retries: 2,
      costUsd: 0.004,
    });
    const logged = await entries(logPath);
    expect(logged).toMatchObject([
      { status, error: type },
      { status, error: type, retry: 1 },
      { status: 200, error: null, retry: 2, costUsd: 0.004 },
    ]);
    expect(logged[0]).not.toHaveProperty("retry");
  });

  it("waits as long as retry-after-ms asks before it retries", async () => {
    const { token } = open();
    const started = performance.now();

    await client(token).messages.create(
      ask({ status: 429, type: "rate_limit_error", times: 1, retryAfterMs: 300 }),
    );

    expect(performance.now() - started).toBeGreaterThanOrEqual(300);
    expect(mock.requests).toHaveLength(2);
  });

  it("does not retry an error that the same request would get again", async () => {
    const { token } = open();

    const response = await post(token, ask({ status: 400, type: "invalid_request_error" }));

    expect(response.status).toBe(400);
    expect(mock.requests).toHaveLength(1);
    expect(await proxy.closeTask(token)).toMatchObject({ requests: 1, retries: 0 });
  });

  it("passes the last error through after its retries, and the SDK may retry it", async () => {
    const { token } = open();

    const failed = client(token, 1)
      .messages.create(ask({ status: 529, type: "overloaded_error" }))
      .catch((error: unknown) => error);

    expect(await failed).toMatchObject({ status: 529, type: "overloaded_error" });
    expect(mock.requests).toHaveLength(6);
    expect(await proxy.closeTask(token)).toMatchObject({
      requests: 6,
      upstreamErrors: 6,
      retries: 4,
      costUsd: 0,
    });
  });

  it("stops waiting to retry once the task closes", async () => {
    await proxy.close();
    await start({ retry: { retries: 2, baseDelayMs: 60_000, maxDelayMs: 60_000 } });
    const { token } = open();

    const failed = post(token, ask({ status: 529, type: "overloaded_error" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const usage = await proxy.closeTask(token);

    expect(usage).toMatchObject({ requests: 1, retries: 0 });
    expect((await failed).status).toBe(529);
  });

  it("answers 502 when the API cannot be reached, after its retries", async () => {
    await proxy.close();
    await start({ upstreamUrl: "http://127.0.0.1:9" });
    const { token, logPath } = open();

    const response = await post(token, ask("hi"));

    expect(response).toMatchObject({ status: 502, body: { error: { type: "api_error" } } });
    expect(await proxy.closeTask(token)).toMatchObject({
      requests: 3,
      upstreamErrors: 3,
      retries: 2,
    });
    expect(await entries(logPath)).toMatchObject([
      { kind: "forwarded", status: 502, error: "upstream_unreachable", tokens: null },
      { status: 502, error: "upstream_unreachable", retry: 1 },
      { status: 502, error: "upstream_unreachable", retry: 2 },
    ]);
  });

  it("closes a task after its requests in flight, then denies its token", async () => {
    const { token } = open();
    const slow = { delayMs: 200, usage: { input_tokens: 10, output_tokens: 1 } };

    const inFlight = post(token, ask(slow));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const usage = await proxy.closeTask(token);

    expect(usage).toMatchObject({ requests: 1, inputTokens: 10 });
    expect((await inFlight).status).toBe(200);
    expect((await post(token, ask("hi"))).status).toBe(401);
  });
});

describe("the model proxy for a Fireworks model", () => {
  const kimi = "accounts/fireworks/models/kimi-k3p1-pro";
  const submitAnswer = {
    name: "submit_answer",
    description: "Submit your final answer to the issue.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { root_causes: { type: "array", items: { type: "object" } } },
      required: ["root_causes"],
      additionalProperties: false,
    },
  };
  const agentRequest = (text: object | string) => ({
    ...ask(text),
    system: [
      { type: "text", text: "You are a DevOps assistant.", cache_control: { type: "ephemeral" } },
    ],
    tools: [{ type: "bash_20250124", name: "bash" }, submitAnswer],
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "high" },
    cache_control: { type: "ephemeral" },
  });

  beforeEach(async () => {
    await proxy.close();
    await start({ model: kimi });
  });

  it("sends the agent's request with the run's model, a custom bash tool, and the key as a bearer token", async () => {
    const { token } = open();
    const sent = agentRequest("hi");

    expect((await post(token, sent)).status).toBe(200);

    const [request] = mock.requests;
    expect(request?.headers).toMatchObject({ authorization: `Bearer ${realKey}` });
    expect(request?.headers).not.toHaveProperty("x-api-key");
    expect(request?.body).toEqual({
      ...sent,
      model: kimi,
      tools: [
        {
          name: "bash",
          description: expect.any(String),
          input_schema: {
            type: "object",
            properties: {
              command: expect.objectContaining({ type: "string" }),
              restart: expect.objectContaining({ type: "boolean" }),
            },
          },
        },
        submitAnswer,
      ],
    });
  });

  it("prices the usage that Fireworks reports, with cache reads and no cache writes", async () => {
    const { token } = open();
    const usage = {
      input_tokens: 120,
      output_tokens: 21,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 3315,
      cache_creation: null,
      service_tier: null,
      inference_geo: null,
    };

    expect((await post(token, agentRequest({ usage }))).status).toBe(200);

    expect(await proxy.closeTask(token)).toMatchObject({
      inputTokens: 120,
      outputTokens: 21,
      cacheCreation5mInputTokens: 0,
      cacheCreation1hInputTokens: 0,
      cacheReadInputTokens: 3315,
      costUsd: (120 * 2 + 21 * 10 + 3315 * 0.2) / 1e6,
    });
  });

  it("gives each task its own session, so the requests of a task share a cache", async () => {
    const first = open(2, "first");
    const second = open(2, "second");

    await post(first.token, agentRequest("one"));
    await post(first.token, agentRequest("two"));
    await post(second.token, agentRequest("one"));

    const sessions = mock.requests.map((request) => request.headers["x-session-affinity"]);
    expect(sessions[0]).toEqual(expect.any(String));
    expect(sessions[1]).toBe(sessions[0]);
    expect(sessions[2]).not.toBe(sessions[0]);
  });

  it("takes the model by its own ID as well as by the name that the agents call it", async () => {
    const { token } = open();

    expect((await post(token, { ...agentRequest("hi"), model: kimi })).status).toBe(200);
    expect((await post(token, { ...agentRequest("hi"), model: "claude-opus-5-5" })).status).toBe(
      400,
    );
    expect(mock.requests).toHaveLength(1);
  });

  it("denies a client tool that Fireworks cannot take", async () => {
    const { token } = open();
    const tools = [{ type: "text_editor_20250728", name: "str_replace_based_edit_tool" }];

    const response = await post(token, { ...agentRequest("hi"), tools });

    expect(response).toMatchObject({
      status: 400,
      body: { error: { type: "invalid_request_error", message: expect.stringContaining("bash") } },
    });
    expect(mock.requests).toHaveLength(0);
  });
});
