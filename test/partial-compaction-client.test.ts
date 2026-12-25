import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { type ExtensionContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type CompactionProgress, compactPrefix, supportsCompaction } from "../src/modules/partial-compaction/client.ts";

type Model = NonNullable<ExtensionContext["model"]>;
const openai = {
  id: "gpt-test", provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1", input: ["text"],
  cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 },
} as Model;
const codex = {
  ...openai, provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api",
};
const input = [{ role: "developer", content: "system" }, { role: "user", content: "prefix" }];
const compact = { type: "compaction", id: "cmp_1", encrypted_content: "opaque" };
const output = [input[1]!, compact, { type: "reasoning", summary: [], encrypted_content: "more" }];
const payload = {
  model: openai.id, input: [...input, { role: "user", content: "private tail" }],
  previous_response_id: "do-not-link", stream: true, store: false, metadata: { unrelated: true },
  tools: [{ type: "web_search" }], tool_choice: "auto", parallel_tool_calls: false,
  reasoning: { effort: "medium" }, text: { verbosity: "low" }, instructions: "instructions",
  prompt_cache_key: "session", prompt_cache_options: { ttl: "30m" },
};
const signal = new AbortController().signal;

function context(model = openai, auth: unknown = { ok: true, apiKey: "sk-test" }) {
  return { model, modelRegistry: { getApiKeyAndHeaders: async () => auth } } as unknown as ExtensionContext;
}

function mockFetch(t: TestContext, reply = () => Response.json({ output })) {
  const calls: { url: string; init: RequestInit; headers: Headers; body: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = init.body instanceof Uint8Array ? zstdDecompressSync(init.body).toString() : String(init.body);
    calls.push({ url, init, headers: new Headers(init.headers), body: JSON.parse(body) });
    return reply();
  });
  return calls;
}

test("only official provider/API/base combinations may resolve auth or compact", async (t) => {
  const calls = mockFetch(t);
  assert.ok(supportsCompaction(openai));
  assert.ok(supportsCompaction(codex));
  assert.ok(supportsCompaction({ ...codex, baseUrl: `${codex.baseUrl}/codex/responses/` }));
  assert.equal(supportsCompaction(undefined), false);
  for (const model of [
    { ...openai, provider: "proxy" }, { ...codex, api: openai.api }, { ...openai, baseUrl: codex.baseUrl },
    { ...openai, baseUrl: "https://api.openai.com.evil.test/v1" }, { ...codex, baseUrl: `${codex.baseUrl}?x` },
    { ...codex, baseUrl: "http://chatgpt.com/backend-api" },
  ]) {
    assert.equal(supportsCompaction(model), false);
    const ctx = context(model);
    const auth = t.mock.method(ctx.modelRegistry, "getApiKeyAndHeaders");
    await assert.rejects(compactPrefix(ctx, payload, input, signal));
    assert.equal(auth.mock.callCount(), 0);
  }
  await assert.rejects(compactPrefix(context(), { ...payload, model: "other" }, input, signal));
  await assert.rejects(compactPrefix(context(), payload, [], signal));
  assert.equal(calls.length, 0);
});

test("public compact sends only the prefix and cache settings, preserving opaque output and Pi accounting", async (t) => {
  const calls = mockFetch(t, () => Response.json({
    object: "response.compaction", output,
    usage: {
      input_tokens: 100, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 10 },
      output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 105,
    },
  }));
  const model = { ...openai, headers: { "OpenAI-Organization": "old", "OpenAI-Project": "test" } };
  const ctx = context(model, { ok: true, apiKey: "sk-test", headers: { "openai-organization": null, Host: "evil.test" } });
  const auth = t.mock.method(ctx.modelRegistry, "getApiKeyAndHeaders");
  const result = await compactPrefix(ctx, payload, input, signal);
  assert.equal(auth.mock.calls[0]?.arguments[0], model);
  assert.equal(calls.length, 1);
  const { url, init, headers, body } = calls[0]!;
  assert.equal(url, "https://api.openai.com/v1/responses/compact");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.signal, signal);
  assert.equal(headers.get("authorization"), "Bearer sk-test");
  assert.equal(headers.get("openai-project"), "test");
  assert.equal(headers.get("openai-organization"), null);
  assert.equal(headers.get("host"), null);
  assert.deepEqual(body, { model: model.id, input, prompt_cache_key: "session", prompt_cache_options: { ttl: "30m" } });
  assert.deepEqual(result.output, output);
  assert.ok(result.usage);
  const { cost, ...counts } = result.usage;
  assert.deepEqual(counts, { input: 70, output: 5, cacheRead: 20, cacheWrite: 10, reasoning: 3, totalTokens: 105 });
  assert.equal(cost.total.toFixed(6), "0.000210");
});

test("public compact accepts header-only auth and ignores malformed optional usage", async (t) => {
  const calls = mockFetch(t, () => Response.json({ output, usage: { input_tokens: -1, output_tokens: 2 } }));
  const ctx = context(openai, { ok: true, headers: { Authorization: "Bearer test" } });
  const result = await compactPrefix(ctx, payload, input, signal);
  assert.equal(calls[0]?.headers.get("Authorization"), "Bearer test");
  assert.equal(result.usage, undefined);
});

async function codexContext(t: TestContext, authBaseUrl?: string) {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "account" } };
  const access = `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(codex.provider, async () => ({ type: "oauth", access, refresh: "test", expires: Date.now() + 3600000 }));
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
  t.after(() => runtime.dispose());
  if (authBaseUrl) {
    t.mock.method(runtime, "getAuth", async () => ({ auth: { apiKey: access, baseUrl: authBaseUrl } }));
  }
  return { model: codex, modelRegistry: new ModelRegistry(runtime) } as ExtensionContext;
}

const done = { type: "response.output_item.done", output_index: 0, item: compact };
const completed = {
  type: "response.completed",
  response: {
    status: "completed", output: [],
    usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100, input_tokens_details: { cached_tokens: 60 } },
  },
};

function events(...items: { type: string; [key: string]: unknown }[]) {
  return new Response(items.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

test("Codex uses Pi's Responses stream with a final trigger; completed.output can be empty", async (t) => {
  const ctx = await codexContext(t);
  const calls = mockFetch(t, () => events(done, completed));
  const result = await compactPrefix(ctx, payload, input, signal);
  assert.equal(calls.length, 1);
  const { url, headers, body, init } = calls[0]!;
  assert.equal(url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(init.redirect, "error");
  assert.equal(headers.get("chatgpt-account-id"), "account");
  assert.equal(headers.get("accept"), "text/event-stream");
  const { model, tools, parallel_tool_calls, reasoning, text, instructions } = payload;
  assert.deepEqual(body, { model, input: [...input, { type: "compaction_trigger" }], tools, parallel_tool_calls,
    reasoning, text, instructions, store: false, stream: true, include: ["reasoning.encrypted_content"] });
  assert.deepEqual(result.output, [compact]);
  assert.equal(result.usage?.totalTokens, 100);
  assert.equal(result.usage?.cacheRead, 60);
});

test("a stalled Codex stream reports its last safe phase and is cancelled even after HTTP 200", async (t) => {
  const ctx = await codexContext(t);
  const progress: CompactionProgress = { phase: "preparing" };
  const controller = new AbortController();
  let cancelled = false;
  mockFetch(t, () => new Response(new ReadableStream({
    start(stream) {
      const data = { type: "response.compaction.compacting", details: "private" };
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
      setImmediate(() => controller.abort());
    },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } }));
  await assert.rejects(compactPrefix(ctx, payload, input, controller.signal, progress), { name: "AbortError" });
  assert.deepEqual(progress, { phase: "compacting", httpStatus: 200 });
  assert.equal(cancelled, true);
});

test("Codex rejects missing, malformed, duplicate, interrupted and failed checkpoints without disclosing the response", async (t) => {
  const ctx = await codexContext(t);
  const invalid = "Invalid Codex compaction item";
  const interrupted = "Codex stream did not complete";
  const cases: [Response, string][] = [
    [events(completed), invalid],
    [events({ ...done, item: { type: "compaction" } }, completed), invalid],
    [events(done, done, completed), invalid],
    [events(done), interrupted],
    [events(done, { type: "response.incomplete", response: { status: "incomplete" } }), interrupted],
    [events(done, { type: "response.failed", response: { error: { message: "secret" } } }), interrupted],
    [new Response("secret", { status: 404 }), "HTTP 404"],
  ];
  let index = 0;
  const calls = mockFetch(t, () => cases[index++]![0]);
  for (const [, message] of cases) await assert.rejects(compactPrefix(ctx, payload, input, signal), { message });
  assert.equal(calls.length, cases.length);
});

test("unusable credentials and auth endpoint overrides fail closed before fetch", async (t) => {
  const calls = mockFetch(t);
  const redirected = await codexContext(t, "https://proxy.test");
  await assert.rejects(compactPrefix(redirected, payload, input, signal));
  for (const ctx of [
    context(openai, { ok: false, error: "secret" }), context(openai, { ok: true }),
    context(openai, { ok: true, apiKey: "secret", baseUrl: "https://proxy.test" }),
  ]) await assert.rejects(compactPrefix(ctx, payload, input, signal), { message: "Compaction request failed" });
  assert.equal(calls.length, 0);
});

test("rejects unsafe responses and never propagates raw auth, network or response text", async (t) => {
  const invalid = [
    null, {}, { output: [] }, { output: input }, { output: [{ type: "compaction", encrypted_content: " " }] },
    { output: [compact, {}] }, { output: [null, compact] }, { output: [compact, { type: "compaction" }] },
    { output, status: "incomplete" }, { output, error: "secret" }, { output, object: "response" },
  ].map((value) => Response.json(value));
  invalid.push(new Response("secret"));
  mockFetch(t, () => {
    if (!invalid.length) throw new Error("secret");
    return invalid.shift()!;
  });
  const count = invalid.length + 1;
  for (let i = 0; i < count; i++) {
    await assert.rejects(compactPrefix(context(), payload, input, signal), { message: "Compaction request failed" });
  }
});

test("public endpoint reports only the HTTP status, not the body", async (t) => {
  const responses = [new Response("secret", { status: 401 }), Response.redirect("https://proxy.test")];
  mockFetch(t, () => responses.shift()!);
  await assert.rejects(compactPrefix(context(), payload, input, signal), { message: "HTTP 401" });
  await assert.rejects(compactPrefix(context(), payload, input, signal), { message: "HTTP 302" });
});

test("cancellation cuts off a stalled Pi auth lookup and rejects late responses", async (t) => {
  const controller = new AbortController();
  const late = new AbortController();
  const calls = mockFetch(t, () => {
    late.abort();
    return Response.json({ output });
  });
  const request = compactPrefix(context(openai, new Promise(() => {})), payload, input, controller.signal);
  controller.abort(new Error("secret"));
  await assert.rejects(request, { name: "AbortError", message: "Compaction aborted" });
  await assert.rejects(compactPrefix(context(), payload, input, controller.signal), { name: "AbortError" });
  assert.equal(calls.length, 0);
  await assert.rejects(compactPrefix(context(), payload, input, late.signal), { name: "AbortError" });
  assert.equal(calls.length, 1);
});
