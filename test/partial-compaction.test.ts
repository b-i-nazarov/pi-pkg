import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkpointType, projectHistory } from "../src/modules/partial-compaction/history.ts";
import { activatePartialCompaction } from "../src/modules/partial-compaction/index.ts";
import { readSettings, type Settings } from "../src/modules/partial-compaction/settings.ts";
import type { Item } from "../src/modules/partial-compaction/split.ts";

const user = (content: string) => ({ role: "user", content });
const answer = (content: string) => ({ type: "message", role: "assistant", content });
const pair = (id: string) => [
  { type: "function_call", call_id: id, name: "read", arguments: "{}" },
  { type: "function_call_output", call_id: id, output: "file contents" },
];
const old = [user("initial"), answer("old response")];
const next = user("new prompt");
const output = (id: number) => [user("retained"), { type: "compaction", encrypted_content: `opaque${id}` }];
const model = { id: "gpt-test", provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };

function pathFor(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-pkg-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, "partial-compaction.json");
}

function host(t: TestContext, options: Partial<Settings> = { keepRecentTokens: 1 }) {
  const settings = { ...readSettings(pathFor(t)), ...options };
  const sessionManager = SessionManager.inMemory();
  const requests: Item[][] = [];
  const warnings: string[] = [];
  const statuses: (string | undefined)[] = [];
  const ctx = {
    model: { ...model }, sessionManager, tokens: 200_000 as number | null, hasUI: true, signal: new AbortController().signal,
    getContextUsage: () => ({ tokens: ctx.tokens }),
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "mock" }) },
    ui: { notify: (s: string) => warnings.push(s), setStatus: (_: string, s?: string) => statuses.push(s) },
  };
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  const pi = {
    on(name: string, handler: (event: unknown, context: unknown) => unknown) {
      assert(!handlers.has(name));
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    appendEntry: (type: string, data: unknown) => sessionManager.appendCustomEntry(type, JSON.parse(JSON.stringify(data))),
    appendUsage: () => {},
  } as unknown as ExtensionAPI;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).input);
    return Response.json({ output: output(requests.length) });
  });
  const start = () => activatePartialCompaction(pi, settings);
  const stop = start();
  const emit = async (name: string, event = {}) => handlers.get(name)?.(event, ctx);
  const send = async (input: Item[]) => {
    const payload = { model: ctx.model.id, input, tools: [{ type: "web_search" }], store: false };
    const result = await emit("before_provider_request", { payload }) as typeof payload | undefined;
    if (result) assert.deepEqual({ ...result, input }, payload);
    return result?.input ?? input;
  };
  async function request(input: Item[], source?: string) {
    if (source) await emit("input", { source, text: "test" });
    await emit("turn_start");
    if (source) await emit("message_start", { message: user("test") });
    return send(input);
  }
  function respond(tokens: number, output: number) {
    sessionManager.appendMessage({
      role: "assistant", model: model.id, provider: model.provider, api: model.api, content: [], timestamp: 0, stopReason: "stop",
      usage: { input: tokens - 50_000, cacheRead: 50_000, cacheWrite: 0, output, totalTokens: tokens + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  function records(type: string) {
    return sessionManager.getBranch().flatMap((entry) =>
      entry.type === "custom" && entry.customType === type ? [entry.data as Item] : []);
  }
  return { pi, ctx, requests, fetch, sessionManager, warnings, statuses, start, stop, respond, emit, send, request, records };
}

test("settings accept partial overrides, zero hysteresis and false; reject typos and invalid values", (t) => {
  const path = pathFor(t);
  writeFileSync(path, '{"trigger":"turn_end","hysteresisTokens":0,"keepLastToolCall":false}');
  assert.deepEqual(readSettings(path), {
    trigger: "turn_end", thresholdTokens: 200000, hysteresisTokens: 0, keepRecentTokens: 50000, keepLastToolCall: false,
    timeoutMs: 300_000,
  });
  for (const timeoutMs of [1, 600_000, 2_147_483_647]) {
    writeFileSync(path, JSON.stringify({ timeoutMs }));
    assert.equal(readSettings(path).timeoutMs, timeoutMs);
  }
  for (const value of ["oops", "[]", "null", '{"trigger":"turn"}', '{"thresholdTokens":0}', '{"keepRecentTokens":-1}',
    '{"timeoutMs":0}', '{"timeoutMs":1.5}', '{"timeoutMs":2147483648}', '{"timeoutMs":"300000"}',
    '{"hysteresisTokens":2.5}', '{"keepLastToolCall":"false"}', '{"threshold":12}']) {
    writeFileSync(path, value);
    assert.throws(() => readSettings(path), /partial-compaction.json/);
  }
});

test("defaults check only a human prompt at 200k and keep the entire last 50k, including on retry", async (t) => {
  const h = host(t, {});
  const tail = [user("recent"), answer("a".repeat(199_980)), next];
  const raw = [...old, ...tail];
  for (const tokens of [null, 199_999]) {
    h.ctx.tokens = tokens;
    assert.equal(await h.request(raw, "interactive"), raw);
  }
  h.ctx.tokens = 200_000;
  assert.equal(await h.request(raw, "extension"), raw);
  assert.equal(await h.request(raw), raw);
  assert.deepEqual(h.requests, []);
  const updated = await h.request(raw, "interactive");
  assert.deepEqual(updated, [...output(1), ...tail]);
  assert.equal(updated.at(-2), tail[1]);
  assert.deepEqual(await h.send(raw), updated);
  assert.deepEqual(h.requests, [old]);
  assert.deepEqual(raw, [...old, ...tail]);
});

test("a queued human input waits for its user message, not the next tool continuation", async (t) => {
  const h = host(t);
  const raw = [...old, next];
  await h.emit("input", { source: "rpc", streamingBehavior: "followUp", text: next.content });
  await h.request(raw);
  assert.equal(h.requests.length, 0);
  await h.emit("turn_start");
  await h.emit("message_start", { message: next });
  assert.deepEqual(await h.send(raw), [...output(1), next]);
});

test("an extension steer cannot consume queued human follow-ups, including one-at-a-time delivery", async (t) => {
  const h = host(t, { keepRecentTokens: 1, hysteresisTokens: 0 });
  for (const text of ["one", "two"]) await h.emit("input", { source: "interactive", text, streamingBehavior: "followUp" });
  await h.emit("input", { source: "extension", text: "steer", streamingBehavior: "steer" });
  const raw = [...old];
  for (const text of ["steer", "one", "two"]) {
    await h.emit("turn_start");
    await h.emit("message_start", { message: user(text) });
    raw.push(user(text));
    const sent = await h.send([...raw]);
    if (text === "steer") assert.deepEqual(sent, raw);
    else assert.deepEqual(sent, [...output(text === "one" ? 1 : 2), user(text)]);
    raw.push(answer("ok"));
  }
});

test("hysteresis counts new tokens across disable and resume; re-compaction releases superseded calls", async (t) => {
  const h = host(t);
  const first = [...old, user("read the file"), ...pair("a"), next];
  assert.deepEqual(await h.request(first, "rpc"), [...output(1), ...pair("a"), next]);
  h.stop();
  h.respond(210_000, 99_999);
  h.start();
  const last = user("go on");
  const raw = [...first, ...pair("b"), answer("more"), last];
  h.ctx.tokens = 224_999;
  assert.deepEqual(await h.request(raw, "interactive"), [...output(1), ...pair("a"), next, ...pair("b"), answer("more"), last]);
  h.ctx.tokens++;
  h.sessionManager.appendMessage({ role: "user", content: "next", timestamp: 0 });
  assert.deepEqual(await h.request(raw, "interactive"), [...output(2), ...pair("b"), last]);
  assert.deepEqual(h.requests, [[...old, user("read the file")], [...output(1), ...pair("a"), next, answer("more")]]);
  assert.deepEqual(await h.request(raw), [...output(2), ...pair("b"), last]);
});

test("turn_end compacts only after successful tool turns, using end usage and leaving new results untouched", async (t) => {
  const h = host(t, { trigger: "turn_end", keepRecentTokens: 1 });
  const raw = [...old, next];
  for (const outcome of ["error", "aborted"]) {
    await h.request(raw, "interactive");
    await h.emit("turn_end", { outcome, entries: [] });
  }
  h.ctx.tokens = 175_000;
  await h.request(raw);
  assert.deepEqual(h.requests, []);
  h.ctx.tokens = 201_000;
  const end = () => h.emit("turn_end", { outcome: "completed", entries: [] });
  await end();
  assert.deepEqual(h.requests, [old]);
  assert.deepEqual(await h.request([...raw, ...pair("tool")]), [...output(1), next, ...pair("tool")]);
  h.respond(80_000, 115_000);
  h.ctx.tokens = 195_000;
  await end();
  assert.equal(h.requests.length, 1);
});

test("updates are removed only from compact input; restore declarations and latest prefix settings before the original tail", async (t) => {
  const h = host(t);
  const tools = { role: "developer", type: "additional_tools", tools: [{ name: "read", type: "function" }] };
  const effort = (level: string) => ({ type: "configuration_update", reasoning: { effort: level } });
  const text = { format: { type: "json_object" } };
  const tail = [next, effort("low")];
  const raw = [tools, old[0]!, { ...effort("medium"), text }, old[1]!, user("more"), effort("high"), answer("ok"), ...tail];
  const expected = [...output(1), tools, { ...effort("high"), text }, ...tail];
  assert.deepEqual(await h.request(raw, "rpc"), expected);
  assert.deepEqual(h.requests, [[tools, ...old, user("more"), answer("ok")]]);
  assert.deepEqual(await h.request(raw), expected);
});

test("Codex replays instructions, tool declarations and patches exactly once across compaction and resume", (t) => {
  const session = SessionManager.inMemory();
  const key = "openai-codex/gpt-test";
  const controls = [
    { role: "developer", type: "additional_tools", tools: [{ name: "read", type: "function" }] },
    { role: "developer", content: "Only read local files." },
    { role: "developer", content: "Use relative paths." },
  ];
  const tail = [{ role: "developer", content: "Latest update" }, next];
  const raw = [...controls.slice(0, 2), ...old, controls[2]!, user("read it"), ...pair("a"), ...tail];
  const settings = { ...readSettings(pathFor(t)), keepRecentTokens: 1, hysteresisTokens: 0 };
  const plan = projectHistory(raw, key, session).plan(200_000, settings)!;
  const checkpoint = [{ type: "compaction", encrypted_content: "opaque" }];
  const expected = [...checkpoint, ...controls, ...pair("a"), ...tail];
  assert.deepEqual(plan.replay(checkpoint), expected);
  session.appendCustomEntry(checkpointType, plan.checkpoint(checkpoint));
  const resumed = projectHistory([...raw, answer("ok"), user("again")], key, session);
  assert.deepEqual(resumed.input, [...expected, answer("ok"), user("again")]);
  assert.deepEqual(resumed.plan(200_000, settings)?.prefix, [...checkpoint, ...controls, ...tail, answer("ok")]);
});

test("checkpoints are branch-, model- and prefix-specific and superseded by a normal Pi compaction", async (t) => {
  const h = host(t);
  const base = h.sessionManager.appendCustomEntry("other");
  const raw = [...old, next];
  const expected = await h.request(raw, "interactive");
  const compacted = h.sessionManager.getLeafId()!;
  h.sessionManager.branch(base);
  assert.equal(await h.request(raw), raw);
  h.sessionManager.branch(compacted);
  const edited = [user("different"), old[1]!, next];
  assert.equal(await h.request(edited), edited);
  h.ctx.model.id = "another";
  assert.equal(await h.request(raw), raw);
  h.ctx.model.id = model.id;
  assert.deepEqual(await h.request(raw), expected);
  h.sessionManager.appendCompaction("manual", null, 123);
  assert.equal(await h.request(raw), raw);
});

const failureType = "pi-pkg:partial-compaction-failure";

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  t.mock.method(performance, "now", () => Date.now());
  return t.mock.timers;
}

test("a slow request survives two minutes, updates the footer and records duration on the checkpoint", async (t) => {
  const h = host(t);
  const timers = clock(t);
  h.fetch.mock.mockImplementationOnce(async () => {
    timers.tick(125_456);
    return Response.json({ output: output(1) });
  });
  const raw = [...old, next];
  assert.deepEqual(await h.request(raw, "interactive"), [...output(1), next]);
  assert.match(h.statuses[0]!, /0:00 \/ 5:00/);
  assert.match(h.statuses.at(-2)!, /2:05 \/ 5:00/);
  const checkpoint = h.records(checkpointType)[0]!;
  assert.equal(checkpoint.durationMs, 125_456);
  assert.equal(checkpoint.timeoutMs, 300_000);
  assert.equal(checkpoint.contextTokens, 200_000);
  const count = h.statuses.length;
  timers.tick(300_000);
  assert.equal(h.statuses.length, count);
  assert.equal(h.statuses.at(-1), undefined);
  assert.equal(h.fetch.mock.calls[0]!.arguments[1]?.signal?.aborted, false);
  assert.deepEqual(h.records(failureType), []);
});

test("a stalled request is cut off at five minutes, never installs late output, and can retry", async (t) => {
  const h = host(t);
  const timers = clock(t);
  let finish!: (response: Response) => void;
  h.fetch.mock.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  const raw = [...old, next];
  const pending = h.request(raw, "interactive");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const signal = h.fetch.mock.calls[0]!.arguments[1]?.signal;
  assert.ok(signal);
  timers.tick(299_999);
  assert.equal(signal.aborted, false);
  timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await pending, raw);
  assert.match(h.warnings[0]!, /timed out.*5:00/);
  assert.equal(h.statuses.at(-1), undefined);
  assert.deepEqual(h.records(failureType), [{
    model: "openai/gpt-test", trigger: "prompt", contextTokens: 200_000, prefixItems: 2,
    timeoutMs: 300_000, durationMs: 300_000, reason: "timeout", phase: "request",
  }]);
  finish(Response.json({ output: output(99) }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(h.records(checkpointType), []);
  assert.deepEqual(await h.request(raw, "interactive"), [...output(1), next]);
});

test("turn_end honors the override during auth without a UI or leaking a late request", async (t) => {
  const h = host(t, { trigger: "turn_end", keepRecentTokens: 1, timeoutMs: 2500 });
  h.ctx.hasUI = false;
  const timers = clock(t);
  let release!: () => void;
  const auth = new Promise<void>((resolve) => { release = resolve; });
  h.ctx.modelRegistry.getApiKeyAndHeaders = async () => { await auth; return { ok: true, apiKey: "private" }; };
  await h.request([...old, next], "interactive");
  const pending = h.emit("turn_end", { outcome: "completed", entries: [] });
  timers.tick(2500);
  await pending;
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.fetch.mock.callCount(), 0);
  assert.deepEqual(h.records(failureType), [{
    model: "openai/gpt-test", trigger: "turn_end", contextTokens: 200_000, prefixItems: 2,
    timeoutMs: 2500, durationMs: 2500, reason: "timeout", phase: "preparing",
  }]);
  assert.deepEqual(h.warnings, []);
  assert.deepEqual(h.statuses, []);
});

test("cancelling the turn clears the timer without writing a failure", async (t) => {
  const h = host(t);
  const timers = clock(t);
  const turn = new AbortController();
  h.ctx.signal = turn.signal;
  h.fetch.mock.mockImplementationOnce(async () => {
    turn.abort(new Error("private"));
    return Response.json({ output: output(1) });
  });
  const raw = [...old, next];
  assert.equal(await h.request(raw, "rpc"), raw);
  timers.tick(301_000);
  assert.equal(h.sessionManager.getLeafId(), null);
  assert.deepEqual(h.warnings, []);
  assert.equal(h.statuses.length, 2);
  assert.equal(h.statuses.at(-1), undefined);
});

test("failed compaction keeps the last valid projection, clears UI and does not consume hysteresis", async (t) => {
  const h = host(t);
  const raw = [...old, next];
  await h.request(raw, "interactive");
  h.respond(90_000, 110_000);
  const later = [next, answer("more"), user("last")];
  h.fetch.mock.mockImplementationOnce(async () => new Response("private response text", { status: 404 }));
  assert.deepEqual(await h.request([...old, ...later], "interactive"), [...output(1), ...later]);
  assert.deepEqual(h.warnings, ["Partial compaction failed (HTTP 404). Keeping the previous context."]);
  const [failure] = h.records(failureType);
  assert.equal(failure?.reason, "HTTP 404");
  assert.equal(failure?.phase, "response");
  assert.equal(failure?.httpStatus, 404);
  assert.doesNotMatch(JSON.stringify(failure), /private|initial|opaque/);
  assert.equal(h.statuses.at(-1), undefined);
  assert.deepEqual(await h.request([...old, ...later]), [...output(1), ...later]);
  assert.deepEqual(await h.request([...old, ...later], "interactive"), [...output(2), later.at(-1)]);
});

test("a diagnostic write failure still replays the last checkpoint without leaking errors", async (t) => {
  const h = host(t, { keepRecentTokens: 1, hysteresisTokens: 0 });
  const first = [...old, next];
  await h.request(first, "interactive");
  t.mock.method(h.pi, "appendEntry", () => { throw new Error("private storage error"); });
  const more = [answer("ok"), user("again")];
  assert.deepEqual(await h.request([...first, ...more], "interactive"), [...output(1), next, ...more]);
  assert.equal(h.records(checkpointType).length, 1);
  assert.deepEqual(h.warnings, [
    "Partial compaction failed (could not save checkpoint). Keeping the previous context.",
    "Could not save partial compaction diagnostics.",
  ]);
  assert.equal(h.statuses.at(-1), undefined);
});

test("a usage write failure does not turn an installed checkpoint into a failed attempt", async (t) => {
  const h = host(t);
  h.fetch.mock.mockImplementationOnce(async () => Response.json({
    output: output(1), usage: { input_tokens: 100, output_tokens: 5 },
  }));
  Object.assign(h.ctx.model, { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  t.mock.method(h.pi, "appendUsage", () => { throw new Error("private storage error"); });
  const raw = [...old, next];
  assert.deepEqual(await h.request(raw, "interactive"), [...output(1), next]);
  assert.deepEqual(await h.request(raw), [...output(1), next]);
  assert.deepEqual(h.records(failureType), []);
  assert.deepEqual(h.warnings, ["Compacted context, but could not record usage."]);
});

test("disable aborts pending work, removes listeners and prevents a late checkpoint", async (t) => {
  const h = host(t);
  const raw = [...old, next];
  h.fetch.mock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
    h.stop();
    assert.equal(init.signal?.aborted, true);
    return Response.json({ output: output(1) });
  });
  assert.equal(await h.request(raw, "rpc"), raw);
  assert.equal(h.sessionManager.getLeafId(), null);
  assert.deepEqual(h.warnings, []);
  assert.equal(await h.request(raw, "rpc"), raw);
  assert.equal(h.statuses.length, 2);
});
