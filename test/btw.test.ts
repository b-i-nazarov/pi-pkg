import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage as reply, fauxProvider, fauxText, fauxThinking, fauxToolCall as call } from "@earendil-works/pi-ai";
import { initTheme, SessionManager, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { recent } from "../src/modules/btw/context.ts";
import { btw } from "../src/modules/btw/index.ts";
import type { BtwOverlay } from "../src/modules/btw/overlay.ts";
import { settings } from "../src/modules/btw/settings.ts";
import { workspace } from "../src/modules/btw/workspace.ts";

initTheme("dark");
const theme = { fg: (_: string, s: string) => s, bold: String } as unknown as Theme;
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200; i++) { if (check()) return; await delay(10); }
  assert.fail("Timed out waiting for BTW");
}
function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "btw-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function host(t: TestContext) {
  const cwd = directory(t), path = join(cwd, ".btw.json");
  writeFileSync(path, JSON.stringify({ defaultMessage: "Need steering?" }));
  const provider = fauxProvider({ models: [{ id: "side", reasoning: true, contextWindow: 8192 }, { id: "other" }], tokensPerSecond: 100000 });
  const modelRegistry = createModels();
  modelRegistry.setProvider(provider.provider);
  const sessionManager = SessionManager.inMemory(cwd);
  sessionManager.appendMessage(user("Main goal"));
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const events = new Map<string, (event: unknown) => void>();
  const active = ["read"];
  const pi = {
    registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      assert.ok(!commands.has(name)); commands.set(name, cmd.handler);
    },
    on(name: string, fn: (event: unknown) => void) { events.set(name, fn); return () => events.delete(name); },
    getActiveTools: () => active,
    getAllTools: () => [{ name: "read", sourceInfo: { source: "builtin" } }],
  } as unknown as ExtensionAPI;
  const selections: string[] = ["faux/side"];
  const notices: string[] = [];
  const menus: string[][] = [];
  let popup: BtwOverlay | undefined;
  const ctx = {
    cwd, mode: "tui", modelRegistry, sessionManager, isIdle: () => false, isProjectTrusted: () => true,
    scopedModels: [{ model: provider.getModel(), thinkingLevel: "low" }],
    ui: {
      notify(message: string) { notices.push(message); },
      select(_title: string, items: string[]) { menus.push(items); return selections.shift(); },
      custom(factory: (...args: unknown[]) => BtwOverlay, options: { overlay: boolean; overlayOptions: { anchor: string } }) {
        assert.ok(options.overlay); assert.equal(options.overlayOptions.anchor, "right-center");
        const tui = { terminal: { rows: 35, columns: 160 }, requestRender() {} } as TUI;
        return new Promise<void>(resolve => {
          popup = factory(tui, theme, getKeybindings(), () => { popup = undefined; resolve(); });
          popup.focused = true; popup.render(80);
        });
      },
    },
  } as unknown as ExtensionContext;
  const mod = btw(pi, () => undefined, path);
  const run = (name = "btw") => commands.get(name)!("", ctx);
  const open = async (name = "btw") => {
    const done = run(name);
    await waitFor(() => !!popup);
    return { done, ui: popup!, screen: () => popup!.render(80).map(stripTerminalSequences).join("\n") };
  };
  return { provider, sessionManager, ctx, cwd, selections, menus, notices, path, events, active, run, open, enable: () => mod.activate(pi, ctx) };
}

test("scoped settings, disabled/re-enabled commands and invalid settings never change the main model or overwrite a bad file", async t => {
  const h = host(t);
  await h.run(); assert.match(h.notices.pop()!, /Enable btw/);
  const stop = h.enable();
  await h.run("btw-model");
  assert.deepEqual(h.menus[0], ["faux/side"]);
  assert.equal(settings(h.path).thinking, "low");
  h.selections.push("high"); await h.run("btw-thinking");
  assert.ok(!h.menus[1]!.includes("max"));
  assert.deepEqual(settings(h.path), { defaultMessage: "Need steering?", model: "faux/side", thinking: "high" });
  stop(); const again = h.enable();
  writeFileSync(h.path, "{"); await h.run("btw-model");
  assert.match(h.notices.pop()!, /Invalid/); assert.equal(readFileSync(h.path, "utf8"), "{");
  assert.equal(h.provider.state.callCount, 0);
  again(); assert.equal(h.events.size, 0);
});

test("popup uses a separate faux provider during a run, refreshes evidence, resumes drafts, resets and follows branch changes", async t => {
  const h = host(t);
  const stop = h.enable();
  const payloads: string[] = [];
  h.provider.setResponses(["First result", "Second result", "Fresh result"].map(answer => (context, options) => {
    assert.equal(options?.reasoning, "low");
    payloads.push(JSON.stringify(context));
    return reply(answer);
  }));
  const first = await h.open();
  assert.match(first.screen(), /Need steering/);
  assert.equal(h.provider.state.callCount, 0);
  h.events.get("message_update")!({ assistantMessageEvent: { type: "text_delta", delta: "Checking now" } });
  first.ui.handleInput("\r"); await waitFor(() => first.screen().includes("First result"));
  assert.match(payloads[0]!, /Checking now/);
  first.ui.handleInput("Follow up"); first.ui.handleInput("\x1b"); await first.done;
  assert.equal(h.sessionManager.getEntries().length, 1);
  h.events.get("message_end")!({ message: { role: "assistant" } });
  h.sessionManager.appendMessage(reply("Tests finished"));
  const second = await h.open();
  assert.match(second.screen(), /Follow up/); assert.equal(h.provider.state.callCount, 1);
  second.ui.handleInput("\r"); await waitFor(() => second.screen().includes("Second result"));
  assert.match(payloads[1]!, /First result/); assert.match(payloads[1]!, /Tests finished/);
  assert.doesNotMatch(payloads[1]!, /Checking now/);
  second.ui.close(); await second.done;
  const fresh = await h.open("btw-new");
  assert.doesNotMatch(fresh.screen(), /First result/);
  fresh.ui.handleInput("\r"); await waitFor(() => fresh.screen().includes("Fresh result"));
  assert.doesNotMatch(payloads[2]!, /Second result/);
  h.events.get("session_tree")!({}); await fresh.done;
  const branch = await h.open(); assert.doesNotMatch(branch.screen(), /Fresh result/);
  stop(); await branch.done; assert.equal(h.sessionManager.getEntries().length, 2);
});

test("tool continuations execute only validated local calls; attempts to write or escape are not dispatched", async t => {
  const h = host(t); const stop = h.enable();
  writeFileSync(join(h.cwd, "example.ts"), "unique-marker\n");
  let followup = "";
  h.provider.setResponses([
    reply([call("search_files", { query: "unique-marker" }), call("read_file", { path: "example.ts" }),
      call("read_file", { path: "../outside" }), call("write", { path: "example.ts", content: "changed" }), call("read_file", {})], { stopReason: "toolUse" }),
    context => { followup = JSON.stringify(context.messages.filter(m => m.role === "toolResult")); return reply("Done searching"); },
  ]);
  const tab = await h.open(); tab.ui.handleInput("\r"); await waitFor(() => tab.screen().includes("Done searching"));
  assert.match(followup, /example.ts:1: unique-marker/);
  assert.deepEqual(JSON.parse(followup).map((r: { isError: boolean }) => r.isError), [false, false, true, true, true]);
  assert.equal(readFileSync(join(h.cwd, "example.ts"), "utf8"), "unique-marker\n");
  stop(); await tab.done;
});

test("pasted absolute project paths work without opening unrelated or ignored files", async t => {
  const h = host(t); const stop = h.enable();
  const file = join(h.cwd, "find me.txt"), ignored = join(h.cwd, ".env"), other = join(directory(t), "other.txt");
  for (const path of [file, ignored, other]) writeFileSync(path, "pasted-file-content");
  let results = "";
  h.provider.setResponses([
    reply([file, ignored, other].map(path => call("read_file", { path })), { stopReason: "toolUse" }),
    context => { results = JSON.stringify(context.messages.filter(m => m.role === "toolResult")); return reply("Checked files"); },
  ]);
  const tab = await h.open();
  tab.ui.handleInput("\x1b[200~\n" + [file, ignored, other].join("\n") + "\x1b[201~");
  assert.equal(h.provider.state.callCount, 0);
  tab.ui.handleInput("\r");
  await waitFor(() => tab.screen().includes("Checked files"));
  assert.deepEqual(JSON.parse(results).map((r: { isError: boolean }) => r.isError), [false, true, true]);
  assert.match(results, /pasted-file-content/);
  stop(); await tab.done;
});

test("restricted sessions don't expose file or memory access", async t => {
  const h = host(t); const stop = h.enable();
  h.active.length = 0;
  const names: string[] = [];
  h.provider.setResponses([context => { names.push(JSON.stringify(context.messages)); return reply("No tools"); }]);
  const tab = await h.open(); tab.screen(); tab.ui.handleInput("\r");
  await waitFor(() => tab.screen().includes("No tools"));
  assert.doesNotMatch(names[0]!, /read_file|search_files|read_memory/);
  stop(); await tab.done;
});

test("cancellation doesn't abort the main agent, accept late answers, or lose the question", async t => {
  const h = host(t); const stop = h.enable();
  let finish!: (message: ReturnType<typeof reply>) => void;
  const late = new Promise<ReturnType<typeof reply>>(resolve => { finish = resolve; });
  h.provider.setResponses([() => late, reply("Retry worked")]);
  const tab = await h.open(); tab.ui.handleInput("\r"); await waitFor(() => h.provider.state.callCount === 1);
  tab.ui.handleInput("\x1b"); await waitFor(() => tab.screen().includes("Cancelled"));
  assert.match(tab.screen(), /Need steering/);
  finish(reply("obsolete"));
  tab.ui.handleInput("\r"); await waitFor(() => tab.screen().includes("Retry worked"));
  assert.doesNotMatch(tab.screen(), /obsolete/); stop(); await tab.done;
});

test("projection honors omissions, replacements and visible-only history with parallel tool outcomes and a bounded tail", () => {
  const sessionManager = SessionManager.inMemory();
  const ctx = { sessionManager, isIdle: () => false } as unknown as ExtensionContext;
  sessionManager.appendContextEdit(sessionManager.appendMessage(user("erased")), null);
  sessionManager.appendContextEdit(sessionManager.appendMessage(user("old goal")), { content: "actual goal" });
  sessionManager.appendCustomMessageEntry("secret", "hidden", false);
  sessionManager.appendMessage(reply([fauxThinking("private reasoning"), fauxText("Investigation"),
    call("read", { path: "index.ts", token: "bad-token" }, { id: "a" }), call("check", {}, { id: "b" })]));
  sessionManager.appendMessage({ role: "toolResult", toolCallId: "a", toolName: "read", isError: true, timestamp: 2,
    content: [fauxText("missing file TOKEN=" + "x".repeat(5000) + "LeakedTail"), { type: "image", data: "hidden-image", mimeType: "image/png" }] });
  const live = { text: "", running: new Map([["b", "check"]]) };
  const text = recent(ctx, live, 2000);
  assert.match(text, /actual goal/); assert.match(text, /read \[error\].*missing file/);
  assert.match(text, /check \[pending\]/); assert.doesNotMatch(text, /private reasoning|hidden|bad-token|erased|old goal|LeakedTail/);
  sessionManager.appendMessage(reply("z".repeat(300000) + "NEWEST"));
  const bounded = recent(ctx, live, 1000);
  assert.ok(bounded.length <= 1000); assert.match(bounded, /actual goal/); assert.match(bounded, /NEWEST/);
});

test("workspace rejects hidden, ignored, credential and symlink paths, including a file replaced after listing", async t => {
  const root = directory(t);
  for (const key of [".env", "private.key", "auth.json", "ignored.txt", "normal.txt"]) writeFileSync(join(root, key), "marker");
  writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
  symlinkSync(".env", join(root, "link"));
  const files = await workspace(root, new AbortController().signal);
  assert.equal(await files.search("marker"), "normal.txt:1: marker");
  for (const key of [".env", "private.key", "auth.json", "ignored.txt", "link", "../file", join(root, "normal.txt")]) await assert.rejects(files.read(key));
  rmSync(join(root, "normal.txt")); symlinkSync(".env", join(root, "normal.txt"));
  await assert.rejects(files.read("normal.txt"));
});
