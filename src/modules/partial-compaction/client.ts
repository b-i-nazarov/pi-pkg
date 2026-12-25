import { calculateCost, type OpenAICodexResponsesOptions, type ProviderHeaders, type Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Item } from "./split.ts";

type Model = NonNullable<ExtensionContext["model"]>;
const openai = "https://api.openai.com/v1";
const codex = "https://chatgpt.com/backend-api";

function endpoint(model: ExtensionContext["model"], baseUrl = model?.baseUrl) {
  if (typeof baseUrl !== "string") return;
  const base = baseUrl.replace(/\/+$/, "");
  if (model?.provider === "openai" && model.api === "openai-responses" && base === openai) {
    return `${openai}/responses/compact`;
  }
  if (model?.provider === "openai-codex" && model.api === "openai-codex-responses" &&
    (base === codex || base === `${codex}/codex` || base === `${codex}/codex/responses`)) {
    return `${codex}/codex/responses`;
  }
}

export function supportsCompaction(model: ExtensionContext["model"]): boolean {
  return endpoint(model) !== undefined;
}

// Only locally constructed diagnostics may be displayed; provider errors can contain prompt text.
export class CompactionError extends Error {}

export interface CompactionProgress {
  phase: "preparing" | "request" | "response" | "compacting" | "finishing";
  httpStatus?: number;
}

async function compactCodex(
  ctx: ExtensionContext, model: Model, payload: Item, input: Item[], signal: AbortSignal, progress: CompactionProgress,
) {
  const { tools, parallel_tool_calls, reasoning, text, instructions } = payload;
  const output: Item[] = [];
  let completed = false;
  // Codex V2 is a normal Responses stream with a trigger, not the public /responses/compact route.
  const options: OpenAICodexResponsesOptions = {
    signal, transport: "sse", disableContinuation: true, maxRetries: 0,
    fetch(url, init) {
      if (url !== endpoint(model)) throw new Error();
      signal.throwIfAborted();
      progress.phase = "request";
      return fetch(url, { ...init, redirect: "error" });
    },
    onPayload: () => ({
      model: model.id, input: [...input, { type: "compaction_trigger" }], store: false, stream: true,
      include: ["reasoning.encrypted_content"], tools: tools ?? [], parallel_tool_calls: parallel_tool_calls ?? true,
      reasoning, text, instructions: typeof instructions === "string" && instructions.trim() ? instructions : undefined,
    }),
    onResponse(response) {
      progress.phase = "response";
      progress.httpStatus = response.status;
    },
    onProviderStreamEvent(event) {
      if (!isObject(event)) return;
      if (event.type === "response.compaction.compacting") progress.phase = "compacting";
      // The terminal event's output can be empty. Only finalized items are usable.
      if (event.type === "response.output_item.done" && isObject(event.item) && event.item.type === "compaction") {
        progress.phase = "finishing";
        output.push(event.item);
      }
      if (event.type === "response.completed") completed = true;
    },
  };
  const result = await ctx.modelRegistry.complete(model, { messages: [] }, options);
  const status = progress.httpStatus;
  if (status !== undefined && status >= 300) throw new CompactionError(`HTTP ${status}`);
  if (!completed || result.stopReason !== "stop") throw new CompactionError("Codex stream did not complete");
  if (output.length !== 1 || !validOutput(output)) throw new CompactionError("Invalid Codex compaction item");
  return { output, usage: result.usage };
}

function requestHeaders(model: Model, apiKey?: string, overrides?: ProviderHeaders) {
  const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
  if (apiKey) headers.set("Authorization", `Bearer ${apiKey}`);
  for (const source of [model.headers, overrides]) {
    for (const [key, value] of Object.entries(source ?? {})) {
      if (!/^(authorization|openai-project|openai-organization)$/i.test(key)) continue;
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
  }
  if (!/^Bearer \S+$/i.test(headers.get("Authorization") ?? "")) throw new Error();
  return headers;
}

export function isObject(value: unknown): value is Item {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validOutput(output: unknown): output is Item[] {
  if (!Array.isArray(output)) return false;
  let compacted = false;
  for (const item of output) {
    if (!isObject(item)) return false;
    if (item.type === "compaction") {
      if (typeof item.encrypted_content !== "string" || !item.encrypted_content.trim()) return false;
      compacted = true;
    } else if (item.type === undefined || item.type === "message") {
      if (typeof item.role !== "string" || !(typeof item.content === "string" || Array.isArray(item.content))) return false;
    } else if (typeof item.type !== "string" || !item.type.trim()) return false;
  }
  return compacted;
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function normalizeUsage(model: Model, raw: unknown): Usage | undefined {
  if (!isObject(raw)) return;
  const { input_tokens: input, output_tokens: output, input_tokens_details, output_tokens_details } = raw;
  if (!tokenCount(input) || !tokenCount(output)) return;
  const details = isObject(input_tokens_details) ? input_tokens_details : {};
  const cacheRead = details.cached_tokens ?? 0;
  const cacheWrite = details.cache_write_tokens ?? 0;
  if (!tokenCount(cacheRead) || !tokenCount(cacheWrite) || cacheRead + cacheWrite > input) return;
  const reasoning = isObject(output_tokens_details) ? output_tokens_details.reasoning_tokens : undefined;
  const usage: Usage = {
    input: input - cacheRead - cacheWrite, output, cacheRead, cacheWrite,
    totalTokens: tokenCount(raw.total_tokens) ? raw.total_tokens : input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  if (tokenCount(reasoning) && reasoning <= output) usage.reasoning = reasoning;
  calculateCost(model, usage);
  return usage;
}

async function compactOpenAI(
  ctx: ExtensionContext, model: Model, payload: Item, input: Item[], signal: AbortSignal, progress: CompactionProgress,
) {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  signal.throwIfAborted();
  if (!auth.ok) throw new Error();
  const url = endpoint(model, auth.baseUrl);
  if (!url) throw new Error();
  const headers = requestHeaders(model, auth.apiKey, auth.headers);
  const { prompt_cache_key, prompt_cache_options, prompt_cache_retention } = payload;
  const body = { model: model.id, input, prompt_cache_key, prompt_cache_options, prompt_cache_retention };
  progress.phase = "request";
  const response = await fetch(url, {
    method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal,
  });
  progress.phase = "response";
  progress.httpStatus = response.status;
  if (!response.ok || response.redirected) {
    await response.body?.cancel();
    throw new CompactionError(`HTTP ${response.status}`);
  }
  const result: unknown = await response.json();
  if (!isObject(result) || result.error != null || (result.status !== undefined && result.status !== "completed") ||
    (result.object !== undefined && result.object !== "response.compaction") || !validOutput(result.output)) {
    throw new Error();
  }
  const usage = normalizeUsage(model, result.usage);
  return usage ? { output: result.output, usage } : { output: result.output };
}

export async function compactPrefix(
  ctx: ExtensionContext, payload: Item, input: Item[], signal: AbortSignal,
  progress: CompactionProgress = { phase: "preparing" },
): Promise<{ output: Item[]; usage?: Usage }> {
  const model = ctx.model;
  if (!model || !supportsCompaction(model) || payload.model !== model.id || !input.length) {
    throw new Error("Invalid compaction request");
  }
  // Bound the entire wait, including auth refresh and providers that ignore cancellation.
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => { cancel = () => reject(new Error()); });
  signal.addEventListener("abort", cancel);
  try {
    signal.throwIfAborted();
    const request = model.provider === "openai-codex" ? compactCodex : compactOpenAI;
    const result = await Promise.race([request(ctx, model, payload, input, signal, progress), aborted]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal.aborted) throw new DOMException("Compaction aborted", "AbortError");
    if (error instanceof CompactionError) throw error;
    throw new Error("Compaction request failed");
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
