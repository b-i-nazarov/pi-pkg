import { calculateCost, type ProviderHeaders, type Usage } from "@earendil-works/pi-ai";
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
    return `${codex}/codex/responses/compact`;
  }
}

export function supportsCompaction(model: ExtensionContext["model"]): boolean {
  return endpoint(model) !== undefined;
}

function compactBody(model: Model, payload: Item, input: Item[]) {
  if (model.provider === "openai-codex") {
    const { tools, parallel_tool_calls, reasoning, text, instructions } = payload;
    return {
      model: model.id, input, tools: tools ?? [], parallel_tool_calls: parallel_tool_calls ?? true, reasoning, text,
      instructions: typeof instructions === "string" && instructions.trim() ? instructions : undefined,
    };
  }
  // Pi already includes the developer message in input. Never link to the full previous response.
  const { prompt_cache_key, prompt_cache_options, prompt_cache_retention } = payload;
  return { model: model.id, input, prompt_cache_key, prompt_cache_options, prompt_cache_retention };
}

async function resolveAuth(ctx: ExtensionContext, model: Model, signal: AbortSignal) {
  // Pi's auth resolver has no signal parameter. Stop waiting on cancellation, even during token refresh.
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => { cancel = () => reject(new Error()); });
  signal.addEventListener("abort", cancel);
  try {
    return await Promise.race([ctx.modelRegistry.getApiKeyAndHeaders(model), aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function requestHeaders(model: Model, apiKey?: string, overrides?: ProviderHeaders) {
  const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
  if (apiKey) headers.set("Authorization", `Bearer ${apiKey}`);
  if (model.provider === "openai-codex") {
    // Pi's Codex OAuth resolver returns just the access token. Match its account routing claim.
    const parts = apiKey?.split(".");
    if (parts?.length !== 3 || !parts[1]) throw new Error();
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const account = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof account !== "string" || !account.trim()) throw new Error();
    headers.set("ChatGPT-Account-Id", account);
    headers.set("originator", "pi");
    headers.set("OpenAI-Beta", "responses=experimental");
  } else {
    for (const source of [model.headers, overrides]) {
      for (const [key, value] of Object.entries(source ?? {})) {
        if (!/^(authorization|openai-project|openai-organization)$/i.test(key)) continue;
        if (value === null) headers.delete(key);
        else headers.set(key, value);
      }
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

export async function compactPrefix(
  ctx: ExtensionContext, payload: Item, input: Item[], signal: AbortSignal,
): Promise<{ output: Item[]; usage?: Usage }> {
  const model = ctx.model;
  const url = endpoint(model);
  if (!model || !url || payload.model !== model.id || !input.length) throw new Error("Invalid compaction request");
  try {
    signal.throwIfAborted();
    const auth = await resolveAuth(ctx, model, signal);
    signal.throwIfAborted();
    if (!auth.ok || endpoint(model, auth.baseUrl) !== url) throw new Error();
    const headers = requestHeaders(model, auth.apiKey, auth.headers);
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify(compactBody(model, payload, input)), redirect: "error", signal,
    });
    if (!response.ok || response.redirected) {
      await response.body?.cancel();
      throw new Error();
    }
    const result: unknown = await response.json();
    signal.throwIfAborted();
    if (!isObject(result) || result.error != null || (result.status !== undefined && result.status !== "completed") ||
      (result.object !== undefined && result.object !== "response.compaction") || !validOutput(result.output)) {
      throw new Error();
    }
    const usage = normalizeUsage(model, result.usage);
    return usage ? { output: result.output, usage } : { output: result.output };
  } catch {
    // Auth, header validation and JSON errors can all contain secrets or conversation text.
    if (signal.aborted) throw new DOMException("Compaction aborted", "AbortError");
    throw new Error("Compaction request failed");
  }
}
