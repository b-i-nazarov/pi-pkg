import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSwitches } from "../src/modules.ts";
import { agentMemory } from "../src/modules/agent-memory/index.ts";

function host(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pkg-module-"));
  const root = join(dir, "agent-memory");
  const saved = { ...process.env };
  process.env.AGENT_MEMORY_ROOT = root;
  process.env.INDEX_PATH = join(dir, "missing.sqlite");
  delete process.env.AGENT_MEMORY_CLASSIFIER;
  delete process.env.AGENT_MEMORY_MIRROR;
  t.after(() => {
    for (const key of ["AGENT_MEMORY_ROOT", "INDEX_PATH", "AGENT_MEMORY_CLASSIFIER", "AGENT_MEMORY_MIRROR"]) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  type Listener = (event: unknown, ctx: ExtensionContext) => unknown;
  type Tool = { name: string; exposure?: string; description: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> };
  const handlers = new Map<string, Set<Listener>>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Listener>();
  const branch: { type: string; customType: string; data?: unknown; content?: string }[] = [];
  const active = new Set(["read", "edit", "write", "bash"]);
  const pi = {
    registerCommand(name: string, cmd: { handler: Listener }) { commands.set(name, cmd.handler); },
    getCommands: () => [{ name: "pkg", sourceInfo: { path: "pkg" } }],
    registerTool(tool: Tool) {
      tools.set(tool.name, tool);
      if (tool.exposure === "hidden") active.delete(tool.name); else active.add(tool.name);
    },
    getAllTools: () => [...new Set([...active, ...tools.keys()])].map(name => ({ name,
      sourceInfo: tools.has(name) ? { path: "pkg", source: "extension" } : { path: name, source: "builtin" } })),
    getActiveTools: () => [...active],
    appendEntry(customType: string, data: unknown) { branch.push({ type: "custom", customType, data }); },
    on(name: string, callback: Listener) {
      const listeners = handlers.get(name) ?? new Set<Listener>();
      listeners.add(callback); handlers.set(name, listeners);
      return () => listeners.delete(callback);
    },
  } as unknown as ExtensionAPI;
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "session1", getBranch: () => branch } } as unknown as ExtensionContext;
  const emit = async (name: string, event: object = {}) => {
    const results = await Promise.all([...(handlers.get(name) ?? [])].map(cb => cb(event, ctx)));
    return results.find(r => r !== undefined) as { block?: boolean; message?: { display: boolean; content: string }; entries?: typeof branch; content?: { text: string }[] } | undefined;
  };
  const call = (name: string, input: object) => tools.get(name)!.execute("call", input, undefined, undefined, ctx);
  const pref = join(dir, "prefs.json");
  const mod = createSwitches(pi, [agentMemory(pi)], pref)[0]!;
  const status = async () => {
    let message = "";
    await commands.get("recall-status")!("", { ...ctx, hasUI: true, ui: { notify: (text: string) => { message = text; } } } as ExtensionContext);
    return message;
  };
  return { ctx, root, pi, mod, emit, call, branch, tools, active, pref, status };
}

test("opt-in, user gate, parallel recall, extension messages, text-only audit, restricted tools and teardown", async t => {
  const { ctx, root, mod, emit, call, branch, active, tools } = host(t);
  assert.equal(mod.enabled, false);
  assert.equal(existsSync(root), false);
  mod.toggle(ctx);
  await call("memory_view", { view: "board" });
  assert.ok(active.has("recall"));
  assert.ok(existsSync(join(root, "knowledge/TAGS.md")));
  const start = () => emit("before_agent_start", { messageType: "user", prompt: "task" });
  const read = () => emit("tool_call", { toolName: "read", input: {}, toolCallId: "r" });
  await start();
  assert.ok((await read())?.block);
  assert.equal(await emit("tool_call", { toolName: "context_pager_restore", input: {} }), undefined);
  const batch = (skip: string) => emit("message_end", { message: { role: "assistant", content: [
    { type: "toolCall", name: "read" }, { type: "toolCall", name: "recall", arguments: { skip } },
  ] } });
  await batch(" "); assert.ok((await read())?.block);
  await batch("Trivial request"); assert.equal(await read(), undefined);
  await start(); await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
  assert.equal(branch.at(-1)?.customType, "agent-memory-no-recall");
  await emit("before_agent_start", { messageType: "custom" }); assert.equal(await read(), undefined);
  await emit("input", { text: "task", source: "extension" }); await start();
  await emit("message_end", { message: { role: "user", content: "task" } });
  assert.equal(await read(), undefined);
  active.delete("recall"); await start(); assert.equal(await read(), undefined);
  active.add("recall"); await start(); assert.ok((await read())?.block);
  mod.toggle(ctx);
  assert.equal(await read(), undefined);
  assert.equal(tools.get("recall")?.exposure, "hidden");
  assert.deepEqual([...active], ["read", "edit", "write", "bash"]);
  assert.ok(existsSync(join(root, "knowledge/TAGS.md")));
  mod.toggle(ctx); await call("memory_view", { view: "board" });
  await emit("session_shutdown"); assert.ok(!active.has("recall"));
});

test("mirror opt-in follows module lifetime, skips do no lookup, and failure preserves local recall", async t => {
  const { mod, ctx, root, call, status, tools } = host(t);
  mod.toggle(ctx);
  await call("write", { path: join(root, "knowledge/local.md"),
    content: "---\nkind: gotcha\ntags: [git]\nsummary: Local instruction\n---\n## Source\nTest\n" });
  assert.match(await status(), /Mirror: off/);
  assert.doesNotMatch(tools.get("recall")!.description, /mirror/i);
  mod.toggle();
  process.env.AGENT_MEMORY_MIRROR = join(ctx.cwd, "missing-mirror");
  mod.toggle(ctx);
  await call("recall", { skip: "Greeting" });
  assert.match(await status(), /Mirror: .*not queried/);
  await assert.rejects(call("recall", { tags: ["missing"], why: "Unknown tag" }), /Unknown tag/);
  assert.match(await status(), /Mirror: .*not queried/);
  const result = await call("recall", { tags: ["git"], why: "Find rules" });
  assert.match(result.content[0]!.text, /Local instruction/);
  assert.match(result.content[0]!.text, /Mirror search unavailable/);
  assert.match(await status(), /Mirror: .*unavailable/);
  mod.toggle();
  assert.equal(tools.get("recall")?.exposure, "hidden");
  assert.match(await status(), /agent-memory is off/);
});

test("snapshot appends once, preserves earlier boundary proposals, resumes and returns after compaction", async t => {
  const { ctx, root, mod, call, emit, branch } = host(t);
  mod.toggle(ctx);
  const project = join(root, "projects/demo/status.md");
  await call("write", { path: project, content: "---\nkind: status\ntitle: Test\nstate: active\npriority: P2\n---\n" });
  await call("plan_create", { project: "demo", title: "New plan", summary: "Test", steps: ["Read", "Write"] });
  const prior = { type: "custom", customType: "someone-else" };
  const turn = () => emit("turn_end", { entries: [prior] });
  const entries = (await turn())!.entries!;
  assert.deepEqual(entries[0], prior);
  assert.match(entries[1]!.content!, /New plan/);
  branch.push(...entries);
  assert.equal(await turn(), undefined);
  mod.toggle(ctx); mod.toggle(ctx);
  await call("memory_view", { view: "plans" });
  assert.equal(await turn(), undefined);
  await emit("session_compact");
  const after = (await emit("before_agent_start", { messageType: "user", prompt: "continue" }))!.message!;
  assert.equal(after.display, false);
  assert.equal(after.content, entries[1]!.content);
  await call("plan_step", { step: 1, action: "start" });
  assert.match((await turn())!.entries![1]!.content!, /Read \(you\)/);
  assert.equal(await turn(), undefined);
  await emit("session_shutdown");
});

test("warning appends to tool result without changing the original; seen cards persist across reload", async t => {
  const { root, emit, call, tools, pref, pi } = host(t);
  writeFileSync(pref, '{"agent-memory":true}');
  createSwitches(pi, [agentMemory(pi)], pref);
  await emit("session_start");
  const key = "knowledge/git-tip.md";
  await call("write", { path: join(root, key), content: "---\nkind: gotcha\ntags: [git]\nsummary: Git commit check\n---\n# Git\n## Source\nFixture\n" });
  const event = { toolName: "bash", toolCallId: "call", input: { command: "git commit" }, content: [{ type: "text", text: "original" }] };
  assert.equal(await emit("tool_call", event), undefined);
  const result = await emit("tool_result", event);
  assert.equal(event.content.length, 1);
  assert.match(result!.content![1]!.text, /Git commit check/);
  await emit("tool_execution_end", event);
  await emit("session_shutdown");
  assert.equal(tools.get("recall")?.exposure, "hidden");
  const fresh = createSwitches(pi, [agentMemory(pi)], pref)[0]!;
  await emit("session_start");
  const second = await call("recall", { why: "check", tags: ["git"] });
  assert.match(second.content[0]!.text, /already shown/);
  fresh.toggle();
});
