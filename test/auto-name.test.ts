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
import { herdrReporter } from "../src/modules/auto-name/herdr.ts";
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

async function herdr(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pn-"));
  const path = process.platform === "win32" ? `pn-${process.pid}` : join(dir, "h.sock");
  const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: path, HERDR_PANE_ID: "w1:p2", HERDR_TAB_ID: "w1:t1" };
  const pane = { workspace_id: "w2", tab_id: "w2:t5" };
  let moveAfterList = false;
  const tab = { tab_id: pane.tab_id, label: "2", number: 5, pane_count: 1 };
  const tabs = [{ ...tab, tab_id: "w2:t3", label: "Other" }, tab];
  const updates: { pane_id: string; source: string; seq: number; tokens: { session_name: string | null } }[] = [];
  const renames: { tab_id: string; label: string }[] = [];
  const server = createServer(socket => {
    let text = "";
    socket.setEncoding("utf8").on("data", chunk => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      const { id, method, params } = JSON.parse(text);
      let result;
      switch (method) {
        case "pane.report_metadata":
          updates.push(params);
          result = { type: "ok" };
          break;
        case "pane.get":
          assert.deepEqual(params, { pane_id: env.HERDR_PANE_ID });
          result = { type: "pane_info", pane };
          break;
        case "tab.list":
          assert.deepEqual(params, { workspace_id: pane.workspace_id });
          result = { type: "tab_list", tabs };
          if (moveAfterList) pane.tab_id = "w2:other";
          break;
        case "tab.rename":
          renames.push(params);
          tab.label = params.label;
          result = { type: "tab_info", tab };
          break;
        default: assert.fail("Unexpected Herdr method: " + method);
      }
      const line = JSON.stringify({ id, result }) + "\n";
      socket.write(line.slice(0, 7));
      setImmediate(() => socket.end(line.slice(7)));
    });
  });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${path}` : path); await once(server, "listening");
  return { env, report: herdrReporter(env), pane, tab, tabs, updates, renames,
    moveDuringLookup() { moveAfterList = true; } };
}

test("Herdr follows the caller's moved pane and displayed position, not the launch tab or stable number", async t => {
  const { env, report, tab, tabs, updates, renames } = await herdr(t);
  await herdrReporter({ ...env, HERDR_ENV: "0" })("Ignored");
  await report("🐛 Fix clipboard");
  await Promise.all([report("Superseded"), report("New title")]);
  assert.equal(tab.label, "New title");
  tabs.shift();
  await report(undefined);
  assert.deepEqual(renames, ["🐛 Fix clipboard", "New title", "1"].map(label => ({ tab_id: "w2:t5", label })));
  assert.equal(updates.length, 3);
  for (const [i, params] of updates.entries()) {
    assert.ok(params.seq > (updates[i - 1]?.seq ?? 0));
    assert.deepEqual(params, { source: "pi-pkg:auto-name", pane_id: "w1:p2", seq: params.seq,
      tokens: { session_name: ["🐛 Fix clipboard", "New title", null][i] } });
  }
});

test("manual Herdr names, non-default numbers and split tabs still get sidebar updates without renames", async t => {
  const { report, tab, renames, updates } = await herdr(t);
  tab.label = "Deploy";
  await report("First");
  tab.label = "42";
  await report("Second");
  tab.label = "2"; tab.pane_count = 2;
  await report("Split");
  assert.deepEqual(renames, []);
  assert.deepEqual(updates.map(u => u.tokens.session_name), ["First", "Second", "Split"]);
  tab.pane_count = 1;
  await report("Pi name");
  tab.label = "My own label";
  await report("Later");
  await report(undefined);
  assert.equal(tab.label, "My own label");
  assert.deepEqual(renames, [{ tab_id: tab.tab_id, label: "Pi name" }]);
});

test("a move between pane and tab lookup cannot rename the single pane left behind", async t => {
  const { moveDuringLookup, report, renames } = await herdr(t);
  moveDuringLookup();
  await report("Moved");
  assert.deepEqual(renames, []);
});

test("rapid reports to an unresponsive server do not queue a timeout per title", { timeout: 3000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pn-"));
  const path = process.platform === "win32" ? `stall-${process.pid}` : join(dir, "h.sock");
  let connections = 0;
  const server = createServer(socket => { connections++; socket.resume(); });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${path}` : path);
  await once(server, "listening");
  const report = herdrReporter({ HERDR_ENV: "1", HERDR_SOCKET_PATH: path, HERDR_PANE_ID: "w1:p2" });
  void report("First");
  await waitFor(() => connections === 2);
  for (let i = 0; i < 10; i++) void report("Queued " + i);
  await report(undefined);
  assert.equal(connections, 3); // First title's metadata and lookup, then one clear.
});

test("missing pane targets and unavailable sockets do not rename unrelated tabs or break Pi", async t => {
  const { report, pane, renames, updates, env } = await herdr(t);
  pane.tab_id = "w2:closed";
  await report("Resume");
  assert.deepEqual(renames, []);
  assert.equal(updates[0]?.tokens.session_name, "Resume");
  await herdrReporter({ ...env, HERDR_SOCKET_PATH: env.HERDR_SOCKET_PATH + "-absent" })("Offline");
});
