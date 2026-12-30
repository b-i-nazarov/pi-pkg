import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSwitches } from "../src/modules.ts";
import { openaiWebSearch, withWebSearch } from "../src/modules/openai-web-search.ts";
import { readPreferences } from "../src/preferences.ts";

const search = { type: "web_search", external_web_access: true };
const read = { type: "function", name: "read" };
const codex = { id: "gpt-test", provider: "openai-codex", api: "openai-codex-responses" };

function configPath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-pkg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "pi-pkg.json");
}

function host(transport = "auto", sessionId = "test-session") {
  type Listener = (event: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, Set<Listener>>();
  const tools = ["read"];
  const pi = {
    getSettings: () => ({ transport }),
    getActiveTools: () => tools,
    on(name: string, handler: Listener) {
      const listeners = handlers.get(name) ?? new Set<Listener>();
      listeners.add(handler);
      handlers.set(name, listeners);
      return () => listeners.delete(handler);
    },
  } as unknown as ExtensionAPI;
  function emit(name: string, event = {}, ctx = {}) {
    return [...(handlers.get(name) ?? [])].map((handler) => handler(event, ctx));
  }
  const sessionManager = { getSessionId: () => sessionId };
  const request = (model = codex) => emit("before_provider_request", { payload: {} }, { model, sessionManager });
  return { pi, tools, emit, request };
}

test("appends one hosted tool without changing the original request", () => {
  const body = { tools: [read], input: [{ role: "user", content: "hello" }], tool_choice: "auto" };
  const updated = withWebSearch(body);
  assert.deepEqual(updated, { ...body, tools: [read, search] });
  assert.deepEqual(body.tools, [read]);
  assert.equal(withWebSearch(updated), undefined);
  const input = [{ type: "additional_tools", tools: [read] }];
  assert.deepEqual(withWebSearch({ input }), { input, tools: [search] });
});

test("respects existing tools, explicit tool choices and malformed payloads", () => {
  for (const body of [
    null, [], { tools: "not a list" }, { tool_choice: "none" }, { tool_choice: { type: "function", name: "read" } },
    { tools: [{ type: "web_search_preview_2025_03_11" }] },
    { tools: [{ type: "namespace", name: "web", tools: [{ name: "run" }] }] },
    { input: [{ type: "additional_tools", tools: [{ type: "function", name: "web_search" }] }] },
    { input: [{ type: "tool_search_output", tools: [search] }] },
  ]) assert.equal(withWebSearch(body), undefined);
});

test("only targets GPT on the matching OpenAI transports and honors no-tools", () => {
  const { pi, request, tools } = host();
  openaiWebSearch.activate(pi);
  assert.deepEqual(request(), [{ tools: [search] }]);
  assert.deepEqual(request({ ...codex, provider: "openai", api: "openai-responses" }), [{ tools: [search] }]);
  assert.deepEqual(request({ ...codex, provider: "proxy" }), [undefined]);
  assert.deepEqual(request({ ...codex, api: "openai-completions" }), [undefined]);
  assert.deepEqual(request({ ...codex, id: "qwen" }), [undefined]);
  tools.length = 0;
  assert.deepEqual(request(), [undefined]);
});

test("refreshes only this Codex connection once after reload or a mid-session toggle", (t) => {
  const closed: (string | undefined)[] = [];
  t.after(registerSessionResourceCleanup((id) => { closed.push(id); }));
  const { pi, request, emit } = host();
  const mod = createSwitches(pi, [openaiWebSearch], configPath(t))[0]!;
  emit("session_start", { reason: "startup" });
  request();
  assert.deepEqual(closed, []);
  emit("session_start", { reason: "reload" });
  request({ ...codex, provider: "openai", api: "openai-responses" });
  assert.deepEqual(closed, []);
  request();
  request();
  assert.deepEqual(closed, ["test-session"]);
  mod.toggle();
  request();
  mod.toggle();
  request();
  request();
  assert.deepEqual(closed, ["test-session", "test-session"]);
});

test("does not clear SSE or global resources", (t) => {
  const closed: (string | undefined)[] = [];
  t.after(registerSessionResourceCleanup((id) => { closed.push(id); }));
  for (const { pi, request } of [host("sse"), host("websocket", "")]) {
    openaiWebSearch.activate(pi);
    assert.deepEqual(request(), [{ tools: [search] }]);
  }
  assert.deepEqual(closed, []);
});

test("switches change live, clean up listeners and survive a fresh session", (t) => {
  const path = configPath(t);
  const { pi, request, emit } = host();
  const mod = createSwitches(pi, [openaiWebSearch], path)[0]!;
  assert.equal(mod.enabled, true);
  assert.equal(request().length, 1);
  mod.toggle();
  assert.deepEqual(request(), []);
  const fresh = host();
  const restored = createSwitches(fresh.pi, [openaiWebSearch], path)[0]!;
  assert.equal(restored.enabled, false);
  assert.deepEqual(fresh.request(), []);
  for (let i = 0; i < 3; i++) mod.toggle();
  assert.deepEqual(request(), [{ tools: [search] }]);
  emit("session_shutdown");
  assert.deepEqual(request(), []);
});

test("shutdown waits for asynchronous cleanup already started by a toggle", async t => {
  const { pi, emit } = host();
  let release!: () => void;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const mod = createSwitches(pi, [{ ...openaiWebSearch, activate: () => () => cleanup }], configPath(t))[0]!;
  mod.toggle();
  const [closing] = emit("session_shutdown");
  assert.equal(closing, cleanup);
  release();
  await closing;
});

test("changing one module preserves preferences for other modules", (t) => {
  const path = configPath(t);
  const { pi, request } = host();
  const second = { ...openaiWebSearch, id: "second", defaultEnabled: false };
  const switches = createSwitches(pi, [openaiWebSearch, second], path);
  writeFileSync(path, '{"another-session":true}');
  switches[1]!.toggle();
  switches[0]!.toggle();
  assert.equal(request().length, 1);
  assert.deepEqual(readPreferences(path), { "another-session": true, "openai-web-search": false, second: true });
  assert.throws(() => createSwitches(pi, [second, second], path), /unique/);
});

test("failed saves keep the previous runtime state and never overwrite bad settings", (t) => {
  const path = configPath(t);
  const { pi, request } = host();
  const mod = createSwitches(pi, [openaiWebSearch], path)[0]!;
  writeFileSync(path, "invalid");
  assert.throws(() => mod.toggle(), /Invalid/);
  assert.equal(request().length, 1);
  assert.equal(readFileSync(path, "utf8"), "invalid");
  writeFileSync(path, "{}");
  mod.toggle();
  writeFileSync(path, '{"bad":"false"}');
  assert.throws(() => mod.toggle(), /Invalid/);
  assert.equal(mod.enabled, false);
  assert.deepEqual(request(), []);
});

test("search status clears on completion, abort and deactivation", () => {
  const { pi, request, emit } = host();
  const stop = openaiWebSearch.activate(pi);
  const statuses: (string | undefined)[] = [];
  const ctx = { hasUI: true, ui: { setStatus: (_: string, text?: string) => statuses.push(text) } };
  const progress = (state: string) => emit("provider_stream_event", { data: { type: `response.web_search_call.${state}` } }, ctx);
  request();
  progress("in_progress");
  progress("completed");
  progress("in_progress");
  emit("agent_settled");
  progress("in_progress");
  stop();
  assert.deepEqual(statuses.map(Boolean), [true, false, true, false, true, false]);
});
