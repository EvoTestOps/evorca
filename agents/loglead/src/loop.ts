/**
 * The ReAct loop: the model reasons, calls a tool, reads the result, and
 * repeats until it submits an answer. With a writable skill library, it then
 * reflects: in the same history, it gets a few more tool calls to add and fix
 * skills in its library.
 *
 * Each request sends the same system prompt and tools and appends to the same
 * history, so the cache serves every earlier turn. The system prompt carries a
 * cache breakpoint of its own, which the next task of the scenario reads, and
 * the request's automatic breakpoint follows the end of the history.
 *
 * The loop is in one of two phases. While investigating, the model may run
 * commands and call the LogLead tools, and each such call is one step. A
 * model that ends its turn without a tool call is asked once to submit, and
 * the loop gives up the second time. When the model has made its
 * last allowed tool call, has spent the soft budget, or is past the soft
 * deadline, the loop wraps up: it asks for the answer and refuses commands,
 * and it gives up after two more responses without a valid answer. Once the
 * model submits a valid answer, a task with a reflection reports it through
 * `onAnswer` and starts the reflection, in which the model may run commands
 * and call the LogLead tools. The reflection ends when the model ends its turn
 * without a tool call, has made its last reflection tool call, or is past the
 * reflection's budget or deadline. A task without one ends at the answer.
 *
 * A response cut off at `max_tokens` is discarded and asked again with the
 * next larger limit, because its last block may be an incomplete tool call. A
 * refusal ends the loop. So does an API error that the SDK gives up on, such
 * as the model proxy's `evorca_budget_exhausted` 403, after which no model is
 * left to ask. Every outcome keeps the best answer so far: the submitted one,
 * or the valid part of the last rejected one that had any. Whatever ends the
 * reflection, the submitted answer stands.
 *
 * @module
 */
import Anthropic, { APIError, PermissionDeniedError } from "@anthropic-ai/sdk";
import { submitAnswer } from "./answer.ts";
import { describeResult, type BashSession, type CommandEnd } from "./bash.ts";
import type { ToolServer } from "./mcp.ts";
import { bash, logLeadPrefix, type Limits, type Prompt } from "./prompt.ts";
import { isRecord } from "./task.ts";
import { addUsage, costUsd, noUsage, type Prices, type Usage } from "./usage.ts";

/** The effort levels of `output_config.effort`. */
export const efforts = ["low", "medium", "high", "xhigh", "max"] as const;

/** One effort level. */
export type Effort = (typeof efforts)[number];

/**
 * How the loop calls the model. `maxTokens` lists the output limits to try in
 * order, the next one after a response stops at `max_tokens`. `softBudgetUsd`
 * and `deadline`, a time in milliseconds since the epoch, start the wrap-up.
 */
export type Settings = {
  readonly model: string;
  readonly effort: Effort;
  readonly prices: Prices;
  readonly maxTokens: readonly [number, ...number[]];
  readonly softBudgetUsd?: number;
  readonly deadline?: number;
  readonly reflectionBudgetUsd?: number;
  readonly reflectionDeadline?: number;
};

/** Why the loop began to wrap up. */
export type WrapUpReason = "steps" | "budget" | "time";

/** Why the loop ended. */
export type StopCause =
  | "submitted"
  | "no-answer"
  | "budget-exhausted"
  | "refusal"
  | "max-tokens"
  | "context-window"
  | "api-error";

/** An API error that ended the loop. */
export type ApiErrorSummary = {
  readonly status: number | undefined;
  readonly errorType: string | null;
  readonly message: string;
};

/**
 * Why the reflection ended: the model was `done`, it made its last tool call,
 * it reached the reflection's budget or deadline, or a refusal, a full output
 * or context, or an API error cut it short.
 */
export type ReflectionEnd = "done" | "steps" | "budget" | "time" | "cut-short";

/** The reflection of one task: how it ended, its tool calls, its responses, and its cost. */
export type Reflection = {
  readonly end: ReflectionEnd;
  readonly steps: number;
  readonly turns: number;
  readonly costUsd: number;
};

/** The part of a task that a tool call belongs to. */
export type PhaseName = "investigation" | "reflection";

/**
 * How the loop ended. `prediction` is the submitted answer as the task's
 * prediction JSON, or else that of the valid part of the last rejected answer
 * that had one, or else undefined. `steps` counts the tool calls of the
 * investigation that ran, and `turns` the model responses, discarded ones and
 * those of the reflection included. `usage` and `costUsd` cover the whole
 * task. `reflection` is set only if the task reflected after its answer.
 */
export type Outcome = {
  readonly stopCause: StopCause;
  readonly wrapUp: WrapUpReason | null;
  readonly answer: "submitted" | "partial" | "none";
  readonly prediction: string | undefined;
  readonly steps: number;
  readonly turns: number;
  readonly usage: Usage;
  readonly costUsd: number;
  readonly error?: ApiErrorSummary;
  readonly refusal?: Anthropic.Messages.RefusalStopDetails | null;
  readonly reflection?: Reflection;
};

/** One entry of the trajectory, without its timestamp. */
export type Event =
  | { readonly type: "user"; readonly text: string }
  | {
      readonly type: "response";
      readonly turn: number;
      readonly maxTokens: number;
      readonly seconds: number;
      readonly costUsd: number;
      readonly message: Anthropic.Message;
    }
  | {
      readonly type: "tool";
      readonly phase?: PhaseName;
      readonly step: number | null;
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
      readonly output: string;
      readonly isError: boolean;
      readonly seconds: number;
      readonly end?: CommandEnd;
    }
  | ({ readonly type: "api-error" } & ApiErrorSummary);

/**
 * What {@link investigate} works with. The prompt reads each `submit_answer`
 * call. With a reflection in the prompt, the loop awaits `onAnswer` with the
 * submitted prediction before the reflection starts. `onAnswer` returns the
 * runner's feedback on the task, if it shows any, which the reflection message
 * then quotes, and each tool event names its phase. `now` returns milliseconds
 * since the epoch.
 */
export type LoopOptions = {
  readonly client: Anthropic;
  readonly prompt: Prompt;
  readonly shell: BashSession;
  readonly logLead: Pick<ToolServer, "call">;
  readonly settings: Settings;
  readonly limits: Limits;
  readonly log: (event: Event) => void;
  readonly onAnswer?: (prediction: string) => Promise<string | undefined>;
  readonly now?: () => number;
};

type Phase =
  | { readonly kind: "investigating"; readonly nudged: boolean }
  | { readonly kind: "wrapping-up"; readonly reason: WrapUpReason; readonly responsesLeft: number };

type ToolResult = { readonly output: string; readonly isError: boolean; readonly end?: CommandEnd };

/** The answer that started the reflection, and the loop's state at that moment. */
type Answered = {
  readonly prediction: string;
  readonly wrapUp: WrapUpReason | null;
  readonly usage: Usage;
  readonly turns: number;
};

const budgetExhausted = "evorca_budget_exhausted";
const wrapUpResponses = 2;

/**
 * Past the model proxy's 15-minute cut, because the SDK retries a request that
 * it times out while the proxy may still serve it.
 */
const requestTimeoutMs = 16 * 60_000;

const nudge =
  "You ended your turn without calling submit_answer. Call submit_answer now with your answer, or continue the investigation with bash if you need more evidence.";

/** Runs the loop for one task until it ends, and returns how it ended. */
export async function investigate(options: LoopOptions): Promise<Outcome> {
  const { client, prompt, shell, logLead, settings, limits, log } = options;
  const now = options.now ?? Date.now;
  const messages: Anthropic.MessageParam[] = [];
  let phase: Phase = { kind: "investigating", nudged: false };
  let usage = noUsage;
  let steps = 0;
  let turns = 0;
  let partial: string | undefined;
  let answered: Answered | undefined;
  let reflectionSteps = 0;
  const reflection = prompt.reflection;
  const maxReflectionSteps = reflection === undefined ? 0 : (limits.maxReflectionSteps ?? 0);
  const phaseOf = (name: PhaseName) => (reflection === undefined ? undefined : name);

  const send = (results: Anthropic.ToolResultBlockParam[], text?: string) => {
    if (text !== undefined) log({ type: "user", text });
    const blocks = text === undefined ? results : [...results, { type: "text" as const, text }];
    messages.push({ role: "user", content: blocks });
  };
  const wrapUp = (reason: WrapUpReason): Phase => ({
    kind: "wrapping-up",
    reason,
    responsesLeft: wrapUpResponses,
  });
  const end = (stopCause: StopCause, extra: Partial<Outcome> = {}): Outcome => {
    const prediction = extra.prediction ?? partial;
    return {
      stopCause,
      wrapUp: phase.kind === "wrapping-up" ? phase.reason : null,
      answer:
        stopCause === "submitted" ? "submitted" : prediction !== undefined ? "partial" : "none",
      prediction,
      steps,
      turns,
      usage,
      costUsd: costUsd(usage, settings.prices),
      ...extra,
    };
  };
  const finish = (
    reflecting: Answered,
    how: ReflectionEnd,
    extra: Partial<Outcome> = {},
  ): Outcome => ({
    stopCause: "submitted",
    wrapUp: reflecting.wrapUp,
    answer: "submitted",
    prediction: reflecting.prediction,
    steps,
    turns,
    usage,
    costUsd: costUsd(usage, settings.prices),
    reflection: {
      end: how,
      steps: reflectionSteps,
      turns: turns - reflecting.turns,
      costUsd: costUsd(usage, settings.prices) - costUsd(reflecting.usage, settings.prices),
    },
    ...extra,
  });
  const stop = (stopCause: StopCause, extra: Partial<Outcome> = {}): Outcome =>
    answered === undefined ? end(stopCause, extra) : finish(answered, "cut-short", extra);

  const respond = async (): Promise<Anthropic.Message> => {
    let message: Anthropic.Message | undefined;
    for (const maxTokens of settings.maxTokens) {
      const started = now();
      message = await client.messages.create(
        {
          model: settings.model,
          max_tokens: maxTokens,
          system: [{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }],
          tools: [...prompt.tools],
          messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: settings.effort },
          cache_control: { type: "ephemeral" },
        },
        { timeout: requestTimeoutMs },
      );
      turns += 1;
      usage = addUsage(usage, message.usage);
      log({
        type: "response",
        turn: turns,
        maxTokens,
        seconds: (now() - started) / 1000,
        costUsd: costUsd(addUsage(noUsage, message.usage), settings.prices),
        message,
      });
      if (message.stop_reason !== "max_tokens") break;
    }
    if (message === undefined) throw new Error("No output limit to try");
    return message;
  };

  const limitReached = (): WrapUpReason | undefined => {
    if (
      settings.softBudgetUsd !== undefined &&
      costUsd(usage, settings.prices) >= settings.softBudgetUsd
    ) {
      return "budget";
    }
    if (settings.deadline !== undefined && now() >= settings.deadline) return "time";
    return undefined;
  };
  const reflectionLimitReached = (): ReflectionEnd | undefined => {
    if (
      settings.reflectionBudgetUsd !== undefined &&
      costUsd(usage, settings.prices) >= settings.reflectionBudgetUsd
    ) {
      return "budget";
    }
    if (settings.reflectionDeadline !== undefined && now() >= settings.reflectionDeadline)
      return "time";
    return undefined;
  };

  const runBash = async (input: unknown): Promise<ToolResult> => {
    if (isRecord(input) && input.restart === true) {
      shell.restart();
      return { output: "The bash session was restarted.", isError: false };
    }
    if (!isRecord(input) || typeof input.command !== "string") {
      return { output: "The bash tool takes a command, or restart: true.", isError: true };
    }
    const result = await shell.run(input.command);
    return {
      output: describeResult(result, limits.commandTimeoutSeconds),
      isError: result.end.kind !== "finished",
      end: result.end,
    };
  };

  const runTool = async (call: Anthropic.ToolUseBlock): Promise<ToolResult> => {
    if (call.name === bash) return runBash(call.input);
    const answer = await logLead.call(call.name.slice(logLeadPrefix.length), call.input);
    return { output: cutMiddle(answer.output, limits.outputChars), isError: answer.isError };
  };

  log({ type: "user", text: prompt.instruction });
  messages.push({ role: "user", content: prompt.instruction });

  for (;;) {
    if (answered !== undefined) {
      const reason = reflectionLimitReached();
      if (reason !== undefined) return finish(answered, reason);
    }
    let response: Anthropic.Message;
    try {
      response = await respond();
    } catch (error) {
      if (!(error instanceof APIError)) throw error;
      const summary: ApiErrorSummary = {
        status: error.status,
        errorType: error.type,
        message: error.message,
      };
      log({ type: "api-error", ...summary });
      return stop(isBudgetExhausted(error) ? "budget-exhausted" : "api-error", { error: summary });
    }
    switch (response.stop_reason) {
      case "refusal":
        return stop("refusal", { refusal: response.stop_details });
      case "max_tokens":
        return stop("max-tokens");
      case "model_context_window_exceeded":
        return stop("context-window");
    }
    // The API rejects an empty assistant message, and merges the user messages around a gap.
    if (response.content.length > 0)
      messages.push({ role: "assistant", content: response.content });

    if (answered !== undefined) {
      const calls = response.content.filter((block) => block.type === "tool_use");
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        const started = now();
        let step: number | null = null;
        let result: ToolResult;
        const runs = call.name === bash || call.name.startsWith(logLeadPrefix);
        if (runs && reflectionSteps < maxReflectionSteps) {
          step = ++reflectionSteps;
          result = await runTool(call);
        } else if (runs) {
          result = { output: "Not run: you have made your last tool call.", isError: true };
        } else if (call.name === submitAnswer) {
          result = { output: "Your answer is recorded and cannot change.", isError: true };
        } else {
          result = { output: `There is no tool named ${call.name}.`, isError: true };
        }
        log(toolEvent(call, phaseOf("reflection"), step, result, started, now()));
        results.push(toolResult(call, result));
      }
      if (calls.length === 0) return finish(answered, "done");
      if (reflectionSteps >= maxReflectionSteps) return finish(answered, "steps");
      send(results);
      continue;
    }

    const wasWrappingUp = phase.kind === "wrapping-up";
    if (phase.kind === "investigating") {
      const reason = limitReached();
      if (reason !== undefined) phase = wrapUp(reason);
    }
    const calls = response.content.filter((block) => block.type === "tool_use");
    const results: Anthropic.ToolResultBlockParam[] = [];
    let submitted: string | undefined;
    for (const call of calls) {
      const started = now();
      let step: number | null = null;
      let result: ToolResult;
      if (submitted !== undefined) {
        result = { output: "Not run: your answer is already recorded.", isError: true };
      } else if (call.name === submitAnswer) {
        step = ++steps;
        const reading = prompt.readAnswer(call.input);
        if (reading.valid) {
          const accepted = { output: "Accepted.", isError: false };
          log(toolEvent(call, phaseOf("investigation"), step, accepted, started, now()));
          if (maxReflectionSteps === 0) return end("submitted", { prediction: reading.prediction });
          submitted = reading.prediction;
          results.push(toolResult(call, accepted));
          continue;
        }
        if (reading.partial !== undefined) partial = reading.partial;
        result = {
          output: `Your answer was not accepted:\n${reading.problems.map((problem) => `- ${problem}`).join("\n")}\nCall submit_answer again with a corrected answer.`,
          isError: true,
        };
      } else if (call.name !== bash && !call.name.startsWith(logLeadPrefix)) {
        result = { output: `There is no tool named ${call.name}.`, isError: true };
      } else if (phase.kind !== "investigating") {
        result = {
          output: "Not run: you cannot run more commands. Call submit_answer now.",
          isError: true,
        };
      } else {
        step = ++steps;
        result = await runTool(call);
      }
      log(toolEvent(call, phaseOf("investigation"), step, result, started, now()));
      results.push(toolResult(call, result));
      if (phase.kind === "investigating" && steps >= limits.maxSteps) phase = wrapUp("steps");
    }

    if (submitted !== undefined) {
      const feedback = await options.onAnswer?.(submitted);
      answered = {
        prediction: submitted,
        wrapUp: phase.kind === "wrapping-up" ? phase.reason : null,
        usage,
        turns,
      };
      send(results, reflection?.message(feedback));
      continue;
    }

    if (phase.kind === "wrapping-up") {
      if (wasWrappingUp) {
        if (phase.responsesLeft <= 1) return end("no-answer");
        phase = { ...phase, responsesLeft: phase.responsesLeft - 1 };
      }
      send(results, wrapUpMessage(phase.reason, limits));
    } else if (calls.length === 0) {
      if (phase.nudged) return end("no-answer");
      phase = { kind: "investigating", nudged: true };
      send(results, nudge);
    } else {
      send(results);
    }
  }
}

function cutMiddle(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const half = Math.floor(chars / 2);
  return `${text.slice(0, half)}\n[${text.length - 2 * half} characters cut]\n${text.slice(-half)}`;
}

function isBudgetExhausted(error: APIError): boolean {
  if (!(error instanceof PermissionDeniedError)) return false;
  const type: string | null = error.type;
  return type === budgetExhausted;
}

function toolResult(
  call: Anthropic.ToolUseBlock,
  result: ToolResult,
): Anthropic.ToolResultBlockParam {
  return {
    type: "tool_result",
    tool_use_id: call.id,
    content: result.output,
    is_error: result.isError,
  };
}

function toolEvent(
  call: Anthropic.ToolUseBlock,
  phase: PhaseName | undefined,
  step: number | null,
  result: ToolResult,
  started: number,
  ended: number,
): Event {
  return {
    type: "tool",
    ...(phase === undefined ? {} : { phase }),
    step,
    id: call.id,
    name: call.name,
    input: call.input,
    output: result.output,
    isError: result.isError,
    seconds: (ended - started) / 1000,
    ...(result.end === undefined ? {} : { end: result.end }),
  };
}

function wrapUpMessage(reason: WrapUpReason, limits: Limits): string {
  const why = {
    steps: `You have made all ${limits.maxSteps} tool calls.`,
    budget: "Your budget for this issue is almost spent.",
    time: "Your time for this issue is almost up.",
  }[reason];
  return `${why} Call submit_answer now with your best answer from what you have found so far. You cannot run more commands.`;
}
