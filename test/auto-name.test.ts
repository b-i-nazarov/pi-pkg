import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage as reply, fauxProvider, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createSwitches } from "../src/modules.ts";
import { autoName } from "../src/modules/auto-name/index.ts";
import { reportName } from "../src/modules/auto-name/herdr.ts";
import { title } from "../src/modules/auto-name/title.ts";

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 150; i++) { if (check()) return; await delay(10); }
  assert.fail("Timed out waiting for naming");
}

function host(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-name-")), path = join(cwd, "model.json");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const provider = fauxProvider({ models: [{ id: "main" }, { id: "mini" }, { id: "other" }], tokensPerSecond: 100000 });
  const registry = createModels(); registry.setProvider(provider.provider);
  const manager = SessionManager.inMemory(cwd);
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
  const notices: string[] = [], names: (string | undefined)[] = [], selections: string[] = [], options: string[][] = [];
  const ctx = {
    mode: "tui", cwd, modelRegistry: registry, model: provider.getModel(), sessionManager: manager,
    scopedModels: provider.models.slice(0, 2).map(model => ({ model })),
    ui: { notify(s: string) { notices.push(s); }, select(_title: string, items: string[]) { options.push(items); return selections.shift(); } },
  } as unknown as ExtensionContext;
  const emit = (name: string, event = {}) => [...handlers.get(name) ?? []].map(fn => fn(event, ctx));
  let choose!: (args: string, ctx: ExtensionContext) => Promise<void>;
  const pi = {
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(handler); handlers.set(name, list);
      return () => list.splice(list.indexOf(handler), 1);
    },
    registerCommand(_name: string, command: { handler: typeof choose }) { assert.equal(choose, undefined); choose = command.handler; },
    getSessionName: () => manager.getSessionName(),
    setSessionName(name: string) {
      manager.appendSessionInfo(name);
      emit("session_info_changed", { name: manager.getSessionName() });
    },
    appendUsage({ kind, model, provider, usage }: UsageRecord) { manager.appendUsage(kind, provider, model, usage); },
  } as unknown as ExtensionAPI;
  const mod = createSwitches(pi, [autoName(pi, path, name => { names.push(name); })], join(cwd, "pkg.json"))[0]!;
  function submit(text: string, source = "interactive", expanded = text) {
    emit("input", { text, source });
    const message = { role: "user" as const, content: expanded, timestamp: Date.now() };
    const results = emit("message_end", { message });
    manager.appendMessage(message);
    return results;
  }
  return { ctx, pi, manager, path, provider, emit, submit, mod, names, options, notices, selections, choose: () => choose("", ctx) };
}

test("titles use one whole emoji, a short summary in the original language and no unsafe terminal text", () => {
  assert.equal(title("👩🏽‍💻 🖥️ Fix   Pi clipboard 🎉"), "👩🏽‍💻 Fix Pi clipboard");
  assert.equal(title("  \"整理项目文件\"  "), "📝 整理项目文件");
  assert.equal(title("🇫🇷 Corriger la connexion Git bientôt"), "🇫🇷 Corriger la connexion Git");
  const long = title("🏗️ " + "界".repeat(60))!;
  assert.ok(visibleWidth(long) <= 31); assert.doesNotMatch(long, /\p{Cc}/u);
  assert.equal(title("📋 Fix /btw copy"), "📋 Fix /btw copy");
  for (const invalid of ["", "📝", "\x1b]2;bad\x07", "summary\nexplanation", "name\u202ehidden", "secret=abcd", "📂 /private/example"]) {
    assert.equal(title(invalid), undefined);
  }
});

test("one background call uses scoped model and bounded unexpanded first input, without polluting the transcript", async t => {
  const h = host(t);
  assert.equal(h.mod.enabled, false);
  await h.choose(); assert.match(h.notices.pop()!, /Enable/);
  h.mod.toggle(h.ctx);
  h.selections.push("faux/mini"); await h.choose();
  assert.ok(!h.options[0]!.includes("faux/other"));
  assert.equal(JSON.parse(readFileSync(h.path, "utf8")).model, "faux/mini");
  let prompt = "", used = "", release!: (result: ReturnType<typeof reply>) => void;
  const delayed = new Promise<ReturnType<typeof reply>>(resolve => { release = resolve; });
  h.provider.setResponses([(context, options, _state, model) => {
    prompt = JSON.stringify(context); used = model.id;
    assert.equal(options?.sessionId, undefined); assert.equal(options?.cacheRetention, "none");
    assert.equal(options?.maxRetries, 0);
    return delayed;
  }]);
  h.emit("input", { source: "interactive", text: "consumed input" });
  assert.equal(h.provider.state.callCount, 0);
  assert.deepEqual(h.submit("Fix copy token=private_value " + "x".repeat(2000) + "private_tail"), [undefined]);
  await waitFor(() => !!used);
  assert.equal(used, "mini"); assert.equal(h.ctx.model!.id, "main");
  assert.match(prompt, /Fix copy/); assert.doesNotMatch(prompt, /expanded skill|private_value|private_tail|consumed input/);
  h.submit("Follow up"); assert.equal(h.pi.getSessionName(), undefined);
  release(reply([fauxThinking("hidden"), fauxText("📋 Fix popup copy")]));
  await waitFor(() => !!h.pi.getSessionName());
  h.submit("One more");
  assert.equal(h.pi.getSessionName(), "📋 Fix popup copy");
  assert.deepEqual(h.names, [undefined, "📋 Fix popup copy"]);
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.manager.buildSessionProjection().messages.map(m => m.role), ["user", "user", "user"]);
  assert.equal(h.manager.getEntries().filter(e => e.type === "usage" && e.kind === "auto-name" && e.model === "mini").length, 1);
  h.pi.setSessionName("Custom"); h.mod.toggle(h.ctx);
  assert.deepEqual(h.names.slice(-2), ["Custom", undefined]); assert.equal(h.pi.getSessionName(), "Custom");
});

test("consumed, transformed, expanded or file-bearing inputs never reach the naming provider", async t => {
  for (const [raw, sent] of [
    ["Sensitive text", "[redacted]"],
    ["/skill:fix", "expanded skill body"],
    ['<file name="/private/notes">private attachment</file>\nDescribe this'],
  ] as const) {
    const h = host(t); h.mod.toggle(h.ctx);
    h.submit(raw, "interactive", sent);
    h.submit("Later follow-up");
    await delay(10);
    assert.equal(h.provider.state.callCount, 0);
  }
});

test("no generation on resume, pre-named or previously cleared sessions, forks, non-TUI sessions or extension input", async t => {
  for (const mode of ["resume", "named", "cleared", "fork", "print", "extension"]) {
    const h = host(t);
    if (mode === "named") h.pi.setSessionName("Launch title");
    if (mode === "cleared") h.pi.setSessionName("");
    if (mode === "resume") h.submit("Old prompt");
    if (mode === "print") h.ctx.mode = "print";
    h.mod.toggle(); h.emit("session_start", { reason: mode === "fork" ? "fork" : "startup" });
    h.submit("Do not name", mode === "extension" ? mode : "interactive");
    await delay(5);
    assert.equal(h.provider.state.callCount, 0, mode);
    if (mode === "named") assert.deepEqual(h.names, ["Launch title"]);
    if (mode === "print") assert.deepEqual(h.names, []);
  }
});

test("manual changes, navigation, switch and disable invalidate pending requests even if a provider replies late", async t => {
  for (const action of ["manual", "tree", "switch", "off", "shutdown"]) {
    const h = host(t); h.mod.toggle(h.ctx);
    let release!: (result: ReturnType<typeof reply>) => void;
    const delayed = new Promise<ReturnType<typeof reply>>(resolve => { release = resolve; });
    h.provider.setResponses([() => delayed]);
    h.submit("Fix clipboard"); await waitFor(() => h.provider.state.callCount === 1);
    if (action === "manual") h.pi.setSessionName("My title");
    if (action === "tree") h.emit("session_tree");
    if (action === "switch") { h.manager.newSession(); h.emit("session_start", { reason: "new" }); }
    if (action === "off") h.mod.toggle(h.ctx);
    if (action === "shutdown") h.emit("session_shutdown");
    release(reply("🚫 Stale name")); await delay(10);
    assert.equal(h.pi.getSessionName(), action === "manual" ? "My title" : undefined, action);
    assert.equal(h.notices.length, 0);
    if (action === "switch") {
      h.provider.setResponses([reply("🆕 New task")]); h.submit("New task");
      await waitFor(() => !!h.pi.getSessionName()); assert.equal(h.pi.getSessionName(), "🆕 New task");
    }
  }
});

test("unavailable or malformed settings never switch providers; provider errors cannot leak or cause repeated calls", async t => {
  for (const content of ['{"model":"faux/other"}', "{", "{}"]) {
    const h = host(t); writeFileSync(h.path, content); h.mod.toggle(h.ctx);
    h.provider.setResponses([reply("", { stopReason: "error", errorMessage: "private provider message" })]);
    h.submit("Sensitive request"); await waitFor(() => h.notices.length === 1);
    h.submit("retry?"); await delay(5);
    assert.equal(h.provider.state.callCount, content === "{}" ? 1 : 0);
    assert.doesNotMatch(h.notices[0]!, /private|Sensitive/);
    assert.equal(readFileSync(h.path, "utf8"), content); assert.equal(h.pi.getSessionName(), undefined);
  }
});

test("Herdr receives only ordered pane token updates and clears, never agent state or tab renames", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pn-"));
  const path = process.platform === "win32" ? `pn-${process.pid}` : join(dir, "h.sock");
  const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: path, HERDR_PANE_ID: "w1:p2" };
  const packets: string[] = [];
  const server = createServer(socket => {
    let text = "";
    socket.on("data", chunk => { text += chunk; if (text.endsWith("\n")) { packets.push(text); socket.end("{}\n"); } });
  });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${path}` : path); await once(server, "listening");
  reportName("Ignored", { ...env, HERDR_ENV: "0" });
  reportName("🐛 Fix clipboard", env); reportName(undefined, env);
  await waitFor(() => packets.length >= 2);
  const requests = packets.map(s => JSON.parse(s)).sort((a, b) => a.params.seq - b.params.seq);
  assert.equal(requests.length, 2); assert.ok(requests[1].params.seq > requests[0].params.seq);
  for (const [i, { method, params }] of requests.entries()) {
    assert.equal(method, "pane.report_metadata");
    assert.deepEqual(params, { source: "pi-pkg:auto-name", pane_id: "w1:p2", seq: params.seq,
      tokens: { session_name: i ? null : "🐛 Fix clipboard" } });
  }
});
