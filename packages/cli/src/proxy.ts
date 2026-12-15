/**
 * The model proxy, which `evorca evaluate` runs on the host for an agent that
 * calls a model. It listens on 127.0.0.1 and forwards one kind of request,
 * `POST /v1/messages` without streaming, to the API that serves the run's
 * model: the Anthropic API, or the Messages API of Fireworks. Each task gets
 * its own token. The proxy maps the token to the task and sends the real API
 * key upstream instead, so no container ever holds the key. It denies a request
 * that breaks the contract or that a spent budget forbids, changes what the
 * provider would refuse, retries a request that the API turns away for the
 * moment, and it appends each request of a task to the task's `requests.jsonl`.
 *
 * @module
 */
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import {
  addEntry,
  budgetExhaustedError,
  costUsd,
  isRecord,
  models,
  noUsage,
  providers,
  tokensOf,
  type Effort,
  type ModelId,
  type ModelUsage,
  type Prices,
  type ProviderName,
  type RequestEntry,
} from "./models.js";

/**
 * What the proxy forwards to and how much it lets the run spend. `spent` is the
 * usage of the run before this session, which counts toward `budgetUsd`.
 * `retry` is `defaultRetry` unless given.
 */
export type ProxyOptions = {
  readonly upstreamUrl: string;
  readonly apiKey: string;
  readonly model: ModelId;
  readonly effort: Effort;
  readonly budgetUsd: number;
  readonly spent: ModelUsage;
  readonly retry?: RetryPolicy;
};

/**
 * How the proxy retries a request that the API answers with 429, 500, 502,
 * 503, or 529, or that cannot reach the API: at most `retries` times. Before
 * retry `n`, counted from 0, it waits as long as the API's `retry-after-ms` or
 * `retry-after` asks, or else `baseDelayMs * 2^n` less up to a quarter, and
 * never longer than `maxDelayMs`.
 */
export type RetryPolicy = {
  readonly retries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
};

/** Four retries, waiting about 1, 2, 4, and 8 seconds unless the API asks for longer. */
export const defaultRetry: RetryPolicy = { retries: 4, baseDelayMs: 1000, maxDelayMs: 60_000 };

/** A running model proxy. */
export type ModelProxy = {
  /** The port on 127.0.0.1 that the proxy listens on. */
  readonly port: number;
  /**
   * Starts accepting requests for a task. It returns the task's token, which
   * the task sends as its API key. The task may spend `budgetUsd`, and its
   * requests go to the file at `logPath`.
   */
  openTask(task: { readonly budgetUsd: number; readonly logPath: string }): string;
  /**
   * Stops accepting the token, waits for the task's requests in flight, and
   * returns the task's usage.
   *
   * @throws Error if the proxy could not append to the task's `requests.jsonl`.
   */
  closeTask(token: string): Promise<ModelUsage>;
  /** Returns the usage of the run so far, `spent` included. */
  usage(): ModelUsage;
  /** Stops the proxy. */
  close(): Promise<void>;
};

type Task = {
  readonly budgetUsd: number;
  readonly logPath: string;
  readonly session: string;
  usage: ModelUsage;
  readonly closed: AbortController;
  readonly inFlight: Set<Promise<void>>;
  turn: Promise<void>;
  logging: Promise<void>;
  logFailure: { readonly error: unknown } | undefined;
};

type Denial = {
  readonly status: number;
  readonly type: string;
  readonly message: string;
  readonly retry?: boolean;
};

type Upstream = { status: number; headers: Record<string, string>; body: Buffer };

/** What one attempt to forward a request got: the API's answer, or no answer in time or at all. */
type Attempt = Upstream | "timeout" | "unreachable";

class UpstreamTimeout extends Error {}

type Policy = { readonly model: ModelId; readonly effort: Effort; readonly route: Route };

/**
 * What the proxy changes in the requests of an agent for a model that the
 * agents do not call by its own ID, so that a run records how its conditions
 * differ from a run of a model that they do. The agent calls the model
 * `agentModel`, and each sentence of `changes` says what else differs.
 */
export type Adaptation = { readonly agentModel: string; readonly changes: readonly string[] };

/**
 * How the proxy reaches a provider: the headers that carry the API key and a
 * task's `session`, the response header that holds the request ID, and the
 * adaptation, if any. `clientTool` returns what the proxy sends for a client
 * tool that the agent runs itself, such as `bash_20250124`, or undefined if
 * the provider cannot take it. `clientTools` names those it takes.
 */
type Route = {
  readonly headers: (apiKey: string, session: string) => Record<string, string>;
  readonly requestIdHeader: string;
  readonly clientTool: (tool: Record<string, unknown>) => Record<string, unknown> | undefined;
  readonly clientTools: string;
  readonly adaptation: Adaptation | undefined;
};

const fireworksBash = {
  description:
    "Runs a command in a bash session that keeps its working directory, variables, and files between calls. Set restart to true to restart the session.",
  input_schema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command to run." },
      restart: { type: "boolean", description: "Restarts the bash session when true." },
    },
  },
};

const routes: Readonly<Record<ProviderName, Route>> = {
  anthropic: {
    headers: (apiKey) => ({ "x-api-key": apiKey }),
    requestIdHeader: "request-id",
    clientTool: (tool) =>
      typeof tool.type === "string" && /^(bash|text_editor|memory)_\d+$/.test(tool.type)
        ? tool
        : undefined,
    clientTools: "the bash, text editor, and memory tools",
    adaptation: undefined,
  },
  fireworks: {
    headers: (apiKey, session) => ({
      authorization: `Bearer ${apiKey}`,
      "x-session-affinity": session,
    }),
    requestIdHeader: "x-request-id",
    clientTool: (tool) =>
      tool.type === "bash_20250124" ? { name: tool.name, ...fireworksBash } : undefined,
    clientTools: "the bash tool bash_20250124",
    adaptation: {
      agentModel: "claude-sonnet-5",
      changes: [
        "The agents price only claude-sonnet-5, so the agent calls the model by that name, and the proxy sends the run's model in its place. The agent's own cost estimate, and the point at which it wraps up for its budget, use the prices of claude-sonnet-5.",
        "Fireworks takes only custom tools, so the proxy sends a bash_20250124 tool as a custom tool of the same name, with a description and an input schema of command and restart.",
        "Fireworks caches prompt prefixes on its own, so cache_control has no effect, and it charges and reports no cache writes. The proxy sends one x-session-affinity per task, so the requests of a task share a cache.",
        "Fireworks turns output_config.effort into its own reasoning effort. Its thinking blocks have an empty signature, and the agent sends them back as they are.",
      ],
    },
  },
};

/**
 * Returns what the proxy changes in the requests of an agent for `model`, or
 * undefined if it changes nothing.
 */
export function adaptationOf(model: ModelId): Adaptation | undefined {
  return routes[models[model].provider].adaptation;
}

const maxBodyBytes = 32 * 2 ** 20;
const maxRequestsInFlight = 4;
const upstreamTimeoutMs = 15 * 60_000;
const forwardedResponseHeaders = [
  "content-type",
  "request-id",
  "x-request-id",
  "retry-after",
  "retry-after-ms",
  "x-should-retry",
];
const retryStatuses: ReadonlySet<number> = new Set([429, 500, 502, 503, 529]);

const bodyRules: readonly ((
  body: Record<string, unknown>,
  policy: Policy,
) => string | undefined)[] = [
  (body) =>
    body.stream === undefined || body.stream === false
      ? undefined
      : "The model proxy does not forward streaming. Leave out stream or set it to false.",
  (body, { model, route }) => {
    const name = route.adaptation?.agentModel ?? model;
    return body.model === name || body.model === model
      ? undefined
      : `This run calls ${name}, not ${JSON.stringify(body.model)}.`;
  },
  (body, { model, effort }) => {
    const config = isRecord(body.output_config) ? body.output_config : {};
    const asked = config.effort ?? models[model].defaultEffort;
    return asked === effort
      ? undefined
      : `This run uses effort ${effort}, not ${JSON.stringify(asked)}. Set output_config.effort.`;
  },
  (body, { route }) =>
    !Array.isArray(body.tools) || body.tools.every((tool) => toolToSend(tool, route) !== undefined)
      ? undefined
      : `The model proxy forwards only tools that the agent runs itself: custom tools and ${route.clientTools}.`,
  (body) =>
    body.mcp_servers === undefined
      ? undefined
      : "The model proxy does not forward mcp_servers, because the API would reach them.",
  (body) =>
    hasUrlSource([body.system, body.messages])
      ? "The model proxy does not forward URL sources, because the API would fetch them."
      : undefined,
  (body) =>
    body.inference_geo === undefined || body.inference_geo === "global"
      ? undefined
      : "The model proxy forwards only global inference, which the price table covers.",
];

/**
 * Starts the model proxy on an unused port of 127.0.0.1.
 *
 * @throws Error if the proxy cannot listen.
 */
export async function startModelProxy(options: ProxyOptions): Promise<ModelProxy> {
  const { provider, prices: priceList } = models[options.model];
  const prices: Prices = priceList.usdPerMTok;
  const route = routes[provider];
  const upstreamName = providers[provider].name;
  const backoff = options.retry ?? defaultRetry;
  const tasks = new Map<string, Task>();
  let runUsage = options.spent;

  const record = (task: Task, entry: RequestEntry) => {
    task.usage = addEntry(task.usage, entry, prices);
    runUsage = addEntry(runUsage, entry, prices);
    task.logging = task.logging
      .then(() => appendFile(task.logPath, `${JSON.stringify(entry)}\n`))
      .catch((error: unknown) => {
        task.logFailure ??= { error };
      });
  };

  const budgetDenial = (task: Task): Denial | undefined => {
    const taskSpent = task.usage.costUsd >= task.budgetUsd;
    if (!taskSpent && runUsage.costUsd < options.budgetUsd) return undefined;
    return {
      status: 403,
      type: budgetExhaustedError,
      message: `The ${taskSpent ? "task's" : "run's"} budget is spent. Answer with what you have.`,
    };
  };

  const server = createServer((req, res) => {
    res.on("error", () => {});
    const token = tokenOf(req.headers);
    const task = token === undefined ? undefined : tasks.get(token);
    if (task === undefined || task.closed.signal.aborted) {
      req.resume();
      reply(res, {
        status: 401,
        type: "authentication_error",
        message: "The model proxy does not know this API key.",
      });
      return;
    }
    if (task.inFlight.size >= maxRequestsInFlight) {
      req.resume();
      deny(res, task, {
        status: 429,
        type: "rate_limit_error",
        message: `The model proxy takes at most ${maxRequestsInFlight} requests of a task at once.`,
      });
      return;
    }
    const handled = handle(req, res, task).catch(() => {
      if (res.headersSent) res.destroy();
      else reply(res, { status: 500, type: "api_error", message: "The model proxy failed." });
    });
    task.inFlight.add(handled);
    void handled.finally(() => task.inFlight.delete(handled));
  });

  const deny = (res: ServerResponse, task: Task, denial: Denial) => {
    record(task, {
      kind: "denied",
      at: new Date().toISOString(),
      status: denial.status,
      error: denial.type,
    });
    reply(res, denial);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, task: Task) => {
    if (req.method !== "POST" || req.url !== "/v1/messages") {
      req.resume();
      return deny(res, task, {
        status: 404,
        type: "not_found_error",
        message: "The model proxy forwards only POST /v1/messages.",
      });
    }
    const spent = budgetDenial(task);
    if (spent !== undefined) {
      req.resume();
      return deny(res, task, spent);
    }
    const text = await readBody(req);
    if (text === undefined) {
      return deny(res, task, {
        status: 413,
        type: "request_too_large",
        message: `The request is larger than ${maxBodyBytes} bytes.`,
      });
    }
    const checked = check(req.headers, text, { ...options, route });
    if ("denial" in checked) return deny(res, task, checked.denial);
    // One request of a task at a time, so the budget check counts every earlier response.
    const turn = task.turn.then(() => send(res, task, req.headers, checked.body));
    task.turn = turn.catch(() => {});
    await turn;
  };

  const send = async (
    res: ServerResponse,
    task: Task,
    headers: IncomingHttpHeaders,
    body: Buffer,
  ) => {
    for (let attempt = 0; ; attempt += 1) {
      const spent = budgetDenial(task);
      if (spent !== undefined) return deny(res, task, spent);
      const upstream = await sendOnce(task, headers, body, attempt);
      const delayMs =
        attempt < backoff.retries ? retryDelayMs(upstream, attempt, backoff) : undefined;
      const retrying =
        delayMs !== undefined &&
        (await sleep(delayMs, true, { signal: task.closed.signal }).catch(() => false));
      if (!retrying) return answer(res, upstream);
    }
  };

  const sendOnce = async (
    task: Task,
    headers: IncomingHttpHeaders,
    body: Buffer,
    attempt: number,
  ): Promise<Attempt> => {
    const started = performance.now();
    const at = new Date().toISOString();
    const upstream = await forward(options, route, task.session, headers, body).catch(
      (error: unknown) =>
        error instanceof UpstreamTimeout ? ("timeout" as const) : ("unreachable" as const),
    );
    const seconds = Math.round(performance.now() - started) / 1000;
    const retried = attempt === 0 ? {} : { retry: attempt };
    if (typeof upstream === "string") {
      const timedOut = upstream === "timeout";
      record(task, {
        kind: "forwarded",
        at,
        status: timedOut ? 504 : 502,
        seconds,
        requestId: null,
        error: timedOut ? "upstream_timeout" : "upstream_unreachable",
        tokens: null,
        costUsd: 0,
        ...retried,
      });
      return upstream;
    }
    const parsed = parseJson(upstream.body.toString("utf8"));
    const succeeded = upstream.status === 200;
    const tokens = succeeded && isRecord(parsed) ? (tokensOf(parsed.usage) ?? null) : null;
    const error = succeeded
      ? null
      : isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.type === "string"
        ? parsed.error.type
        : `http_${upstream.status}`;
    record(task, {
      kind: "forwarded",
      at,
      status: upstream.status,
      seconds,
      requestId: upstream.headers[route.requestIdHeader] ?? null,
      error,
      tokens,
      costUsd: tokens === null ? 0 : costUsd(tokens, prices),
      ...retried,
    });
    return upstream;
  };

  const answer = (res: ServerResponse, upstream: Attempt) => {
    if (typeof upstream === "string") {
      const timedOut = upstream === "timeout";
      return reply(
        res,
        timedOut
          ? {
              status: 504,
              type: "timeout_error",
              message: `The ${upstreamName} did not answer within ${upstreamTimeoutMs / 60_000} minutes. Ask for fewer max_tokens.`,
              retry: false,
            }
          : {
              status: 502,
              type: "api_error",
              message: `The model proxy could not reach the ${upstreamName}.`,
            },
      );
    }
    res.writeHead(upstream.status, { ...upstream.headers, "content-length": upstream.body.length });
    res.end(upstream.body);
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No proxy port.");

  return {
    port: address.port,
    openTask({ budgetUsd, logPath }) {
      const token = `evorca-${randomBytes(24).toString("base64url")}`;
      tasks.set(token, {
        budgetUsd,
        logPath,
        session: randomUUID(),
        usage: noUsage,
        closed: new AbortController(),
        inFlight: new Set(),
        turn: Promise.resolve(),
        logging: Promise.resolve(),
        logFailure: undefined,
      });
      return token;
    },
    async closeTask(token) {
      const task = tasks.get(token);
      if (task === undefined) return noUsage;
      task.closed.abort();
      await Promise.all(task.inFlight);
      await task.logging;
      tasks.delete(token);
      if (task.logFailure !== undefined) throw task.logFailure.error;
      return task.usage;
    },
    usage: () => runUsage,
    async close() {
      for (const task of tasks.values()) task.closed.abort();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Checks a request against the run's policy. It returns the body to forward,
 * serialized again from what it checked, so a duplicate key or a byte that the
 * API would read another way cannot slip past a rule. The body names the run's
 * model, and each client tool is what the provider's route sends for it.
 */
function check(
  headers: IncomingHttpHeaders,
  text: Buffer,
  policy: Policy,
): { readonly denial: Denial } | { readonly body: Buffer } {
  const invalid = (message: string) => ({
    denial: { status: 400, type: "invalid_request_error", message },
  });
  if (headers["anthropic-beta"] !== undefined) {
    return invalid("The model proxy does not forward beta features. Leave out anthropic-beta.");
  }
  const body = parseJson(text.toString("utf8"));
  if (!isRecord(body)) return invalid("The request body must be a JSON object.");
  for (const rule of bodyRules) {
    const reason = rule(body, policy);
    if (reason !== undefined) return invalid(reason);
  }
  const tools = Array.isArray(body.tools)
    ? { tools: body.tools.map((tool) => toolToSend(tool, policy.route)) }
    : {};
  return { body: Buffer.from(JSON.stringify({ ...body, model: policy.model, ...tools })) };
}

async function forward(
  { upstreamUrl, apiKey }: ProxyOptions,
  route: Route,
  session: string,
  headers: IncomingHttpHeaders,
  body: Buffer,
): Promise<Upstream> {
  const url = new URL(`${upstreamUrl.replace(/\/$/, "")}/v1/messages`);
  const version = header(headers, "anthropic-version");
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const upstream = send(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": body.length,
          ...route.headers(apiKey, session),
          ...(version === undefined ? {} : { "anthropic-version": version }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () => {
          const kept = forwardedResponseHeaders.flatMap((name) => {
            const value = header(response.headers, name);
            return value === undefined ? [] : [[name, value] as const];
          });
          resolve({
            status: response.statusCode ?? 502,
            headers: Object.fromEntries(kept),
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    upstream.once("error", reject);
    // Longer than the 10 minutes that the SDKs wait for a response without streaming.
    upstream.setTimeout(upstreamTimeoutMs, () => upstream.destroy(new UpstreamTimeout()));
    upstream.end(body);
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) continue;
    bytes += chunk.length;
    if (bytes <= maxBodyBytes) chunks.push(chunk);
  }
  return bytes > maxBodyBytes ? undefined : Buffer.concat(chunks);
}

function reply(res: ServerResponse, { status, type, message, retry }: Denial) {
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "x-should-retry": String(retry ?? status >= 500),
  });
  res.end(body);
}

/**
 * How long to wait before retry `attempt`, counted from 0, of a request that
 * got `upstream`, or undefined if the request succeeded or is not worth a
 * retry. For a failed request, the API's `x-should-retry` decides first, as it
 * does for the SDK.
 */
function retryDelayMs(
  upstream: Attempt,
  attempt: number,
  { baseDelayMs, maxDelayMs }: RetryPolicy,
): number | undefined {
  if (upstream === "timeout" || (upstream !== "unreachable" && upstream.status < 400)) {
    return undefined;
  }
  const asked = upstream === "unreachable" ? undefined : upstream.headers["x-should-retry"];
  const worth =
    asked === undefined
      ? upstream === "unreachable" || retryStatuses.has(upstream.status)
      : asked === "true";
  if (!worth) return undefined;
  const after = upstream === "unreachable" ? undefined : retryAfterMs(upstream.headers);
  const backoff = baseDelayMs * 2 ** attempt * (1 - Math.random() / 4);
  return Math.min(after ?? backoff, maxDelayMs);
}

/** The wait that `retry-after-ms`, or else `retry-after` in seconds or as a date, asks for. */
function retryAfterMs(headers: Record<string, string>): number | undefined {
  const milliseconds = Number.parseFloat(headers["retry-after-ms"] ?? "");
  if (milliseconds >= 0) return milliseconds;
  const after = headers["retry-after"];
  if (after === undefined) return undefined;
  const seconds = Number.parseFloat(after);
  if (seconds >= 0) return seconds * 1000;
  const date = Date.parse(after);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/**
 * Returns what the proxy sends for `tool` to the provider of `route`: a custom
 * tool as it is, and a client tool as the route sends it. It returns undefined
 * for a tool that the agent does not run itself, or that the provider cannot
 * take.
 */
function toolToSend(tool: unknown, route: Route): Record<string, unknown> | undefined {
  if (!isRecord(tool)) return undefined;
  return tool.type === undefined || tool.type === "custom" ? tool : route.clientTool(tool);
}

function hasUrlSource(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUrlSource);
  if (!isRecord(value)) return false;
  if (isRecord(value.source) && value.source.type === "url") return true;
  return Object.values(value).some(hasUrlSource);
}

/** The task's token, which the SDK sends as `Authorization: Bearer` and curl as `x-api-key`. */
function tokenOf(headers: IncomingHttpHeaders): string | undefined {
  const bearer = /^Bearer (\S+)$/.exec(header(headers, "authorization") ?? "")?.[1];
  return bearer ?? header(headers, "x-api-key");
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
