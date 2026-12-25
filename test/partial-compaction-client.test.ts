import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compactPrefix, supportsCompaction } from "../src/modules/partial-compaction/client.ts";

type Model = NonNullable<ExtensionContext["model"]>;
const openai = {
  id: "gpt-test", provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1",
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
    calls.push({ url, init, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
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

test("Codex routes the resolved token's account and sends its own compact schema", async (t) => {
  const calls = mockFetch(t);
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "account" } };
  const apiKey = `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
  const ctx = context(codex, { ok: true, apiKey });
  await compactPrefix(ctx, payload, input, signal);
  const { url, headers, body } = calls[0]!;
  assert.equal(url, "https://chatgpt.com/backend-api/codex/responses/compact");
  assert.equal(headers.get("Authorization"), `Bearer ${apiKey}`);
  assert.equal(headers.get("chatgpt-account-id"), "account");
  assert.equal(headers.get("originator"), "pi");
  assert.equal(headers.get("accept"), "application/json");
  const { model, tools, parallel_tool_calls, reasoning, text, instructions } = payload;
  assert.deepEqual(body, { model, input, tools, parallel_tool_calls, reasoning, text, instructions });
  await compactPrefix(ctx, { model, instructions: "" }, input, signal);
  assert.deepEqual(calls[1]?.body, { model, input, tools: [], parallel_tool_calls: true });
});

test("unusable credentials and auth endpoint overrides fail closed before fetch", async (t) => {
  const calls = mockFetch(t);
  for (const ctx of [
    context(openai, { ok: false, error: "secret" }), context(openai, { ok: true }),
    context(openai, { ok: true, apiKey: "secret", baseUrl: "https://proxy.test" }),
    context(codex, { ok: true, apiKey: "a.e30.b" }), context(codex, { ok: true, apiKey: "secret" }),
  ]) await assert.rejects(compactPrefix(ctx, payload, input, signal), { message: "Compaction request failed" });
  assert.equal(calls.length, 0);
});

test("rejects unsafe responses and never propagates raw auth, network or response text", async (t) => {
  const invalid = [
    null, {}, { output: [] }, { output: input }, { output: [{ type: "compaction", encrypted_content: " " }] },
    { output: [compact, {}] }, { output: [null, compact] }, { output: [compact, { type: "compaction" }] },
    { output, status: "incomplete" }, { output, error: "secret" }, { output, object: "response" },
  ].map((value) => Response.json(value));
  invalid.push(new Response("secret"), new Response("secret", { status: 401 }), Response.redirect("https://proxy.test"));
  mockFetch(t, () => {
    if (!invalid.length) throw new Error("secret");
    return invalid.shift()!;
  });
  const count = invalid.length + 1;
  for (let i = 0; i < count; i++) {
    await assert.rejects(compactPrefix(context(), payload, input, signal), { message: "Compaction request failed" });
  }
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
