import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { initTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { card, Catalog, starter, vocabulary } from "../src/modules/agent-memory/documents.ts";
import { describePlan, PlanOverlay } from "../src/modules/agent-memory/plan-overlay.ts";
import { PlanUI } from "../src/modules/agent-memory/plan-ui.ts";
import { Stores } from "../src/modules/agent-memory/store.ts";

initTheme("dark");
const theme = { fg: (_: string, s: string) => s, bold: String } as unknown as Theme;
const key = "projects/demo/plans/2026-12-25-demo.md";
const session = "12345678-1234-8000-abcd-abcdef123456";
const source = `---
kind: plan
project: demo
title: "Plan 🗂️ 文件"
status: active
date: 2026-12-25
summary: "Test **Markdown**."
---
# Important **choices**

## Steps
- [x] Inspect the \`file\`
- [>] Verify (@ef123456)
- [!] Check — blocked: access (@deadbeef)
- [ ] Report

## Notes
` + Array.from({ length: 40 }, (_, i) => `Paragraph ${i}\n\n`).join("") + "Last line\n";
const doc = describePlan(key, source, session);
const mouse = (x: number, y: number, wheelDelta?: number): TuiMouseEvent => ({
  type: wheelDelta === undefined ? "click" : "wheel", button: "left", x, y, wheelDelta,
  screenX: x + 5, screenY: y + 3, width: 92, height: 30, shift: false, ctrl: false, alt: false,
});
const screen = (ui: Component, width = 92) => ui.render(width).map(stripTerminalSequences).join("\n");
function terminal() {
  return { mode: "fullscreen", terminal: { rows: 36, columns: 106 }, requestRender() {}, hasOverlay: () => false } as unknown as TUI;
}
function button(ui: Component, name: string) {
  const label = stripTerminalSequences(ui.render(92)[1]!);
  const x = label.indexOf(`[${name}]`);
  assert.ok(x >= 0, `Missing button ${name}: ${label}`);
  ui.handleMouse!(mouse(x + 1, 1));
}
function setup(list = false) {
  const tui = terminal();
  const saved: string[] = [];
  let closed = 0;
  let focused = "";
  const ui = new PlanOverlay(tui, theme, getKeybindings(), {
    done() { closed++; }, refresh() { ui.update(doc); },
    plans: () => [card(key, source), card(key.replace("demo.md", "other.md"), source.replace("Plan 🗂️ 文件", "Other target"))],
    select(path) { focused = path; return doc; },
    async save(base, draft) { assert.equal(base, doc); saved.push(draft); },
  }, list ? undefined : doc);
  ui.focused = true;
  screen(ui);
  return { ui, saved, closed: () => closed, focused: () => focused };
}

test("rendered Markdown contains progress, owners and blockers; wheel and page keys stay inside the preview", () => {
  const { ui, closed } = setup();
  const first = screen(ui);
  for (const expected of ["Important choices", "Test Markdown.", "1/4 done", "Verify  (you)", "blocked: access", "@deadbeef"]) assert.ok(first.includes(expected), first);
  assert.doesNotMatch(first, /\*\*|kind: plan|`file`/);
  assert.ok(ui.handleMouse(mouse(9, 10, 8))?.handled);
  assert.doesNotMatch(screen(ui), /Important choices/);
  ui.handleInput("\x1b[6~");
  assert.doesNotMatch(screen(ui), /blocked: access/);
  ui.handleMouse(mouse(9, 10, 1000));
  assert.match(screen(ui), /Last line/);
  assert.ok(ui.handleMouse(mouse(9, 10, 1))?.handled);
  ui.handleInput("\x1b[H");
  assert.match(screen(ui), /Important choices/);
  button(ui, "Close"); ui.close();
  assert.equal(closed(), 1);
});

test("plan selector filters titles and paths, focuses on click or Enter and does not edit the chat prompt", () => {
  const { ui, focused } = setup(true);
  assert.match(screen(ui), /Choose a plan/);
  ui.handleInput("other");
  assert.doesNotMatch(screen(ui), /Plan 🗂️/);
  ui.handleMouse(mouse(10, 4));
  assert.equal(focused(), key.replace("demo.md", "other.md"));
  assert.match(screen(ui), /\[Edit\]/);
  button(ui, "Plans");
  ui.handleInput("demo.md"); screen(ui); ui.handleInput("\r");
  assert.equal(focused(), key);
  ui.handleInput("l"); ui.handleInput("missing");
  assert.match(screen(ui), /No matching plans/);
  ui.handleInput("\x1b"); assert.match(screen(ui), /Important choices/);
});

test("source editor supports mouse placement, wheel, live Markdown, multiline paste, save and explicit discard", async () => {
  const { ui, saved } = setup();
  button(ui, "Edit");
  assert.match(screen(ui), /Live preview/);
  ui.handleMouse(mouse(4, 7, -4));
  assert.doesNotMatch(screen(ui), /Last line/);
  ui.handleMouse(mouse(4, 7, 6));
  const row = screen(ui).split("\n").findIndex(l => l.includes("Last line"));
  assert.ok(row >= 0);
  ui.handleMouse(mouse(2, row)); ui.handleInput("Now ");
  assert.match(screen(ui), /Now Last line/);
  ui.handleInput("\x1b"); assert.match(screen(ui), /Discard unsaved changes/);
  button(ui, "Keep editing");
  const paste = "**entry**\n".repeat(16);
  ui.handleInput(`\x1b[200~${paste}\x1b[201~`);
  assert.doesNotMatch(screen(ui), /\[paste #/);
  button(ui, "Save");
  await delay(0);
  assert.deepEqual(saved, [source.replace("Last line", `Now ${paste}Last line`)]);
  assert.match(screen(ui), /Saved/);
  ui.handleInput("e"); ui.handleInput("x"); ui.handleInput("\x1b");
  button(ui, "Discard"); assert.match(screen(ui), /\[Edit\]/);
  assert.equal(saved.length, 1);
});

test("all modes fit narrow viewports and wide characters, including after invalidate and resize", () => {
  const { ui } = setup();
  for (const key of ["", "l", "\x1b", "e"]) {
    if (key) ui.handleInput(key);
    for (const width of [1, 11, 12, 24, 37, 92]) {
      ui.invalidate();
      const lines = ui.render(width);
      assert.ok(lines.length <= 34);
      assert.ok(lines.every(l => visibleWidth(l) <= width), `Width ${width}: ${lines.map(visibleWidth)}`);
    }
  }
});

async function live(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pkg-plan-popup-"));
  const stores = new Stores(join(dir, "bank"));
  await stores.init();
  const catalog = new Catalog(stores);
  const controller = new AbortController();
  const memory = { stores, session, signal: controller.signal, ready: Promise.resolve(), catalog,
    vocabulary: () => vocabulary(starter), plan: key as string | undefined,
    focus(k: string) { memory.plan = k; plans.bind(); },
  };
  const tui = terminal();
  let widget: Component | undefined;
  let popup: PlanOverlay | undefined;
  let calls = 0;
  const ctx = { ui: {
    setWidget(_key: string, factory?: (tui: TUI, theme: Theme) => Component) { widget = factory?.(tui, theme); },
    custom(factory: (...args: unknown[]) => PlanOverlay, options: { overlay: boolean }) {
      assert.equal(options.overlay, true);
      calls++;
      return new Promise<void>(resolve => {
        popup = factory(tui, theme, getKeybindings(), () => { popup = undefined; resolve(); });
        screen(popup);
      });
    },
    notify(msg: string) { assert.fail(msg); },
  } } as unknown as ExtensionContext;
  const plans = new PlanUI(memory, ctx);
  t.after(() => { controller.abort(); plans.close(); catalog.close(); rmSync(dir, { recursive: true, force: true }); });
  await stores.change(key, { session, tool: "plan_create" }, () => source);
  plans.bind();
  return { plans, stores, memory, widget: () => widget, popup: () => popup!, calls: () => calls };
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 80; i++) { if (check()) return; await delay(25); }
  assert.fail("Timed out waiting for plan UI");
}

test("clickable indicator opens only one overlay, updates on atomic writes and releases UI on shutdown", async t => {
  const h = await live(t);
  const widget = h.widget()!;
  assert.match(screen(widget), /\/plan .*1\/4/);
  assert.equal(widget.handleMouse!(mouse(87, 0)), undefined);
  widget.handleMouse!(mouse(4, 0)); widget.handleMouse!(mouse(9, 0));
  await waitFor(() => !!h.popup());
  assert.equal(h.calls(), 1);
  await h.stores.change(key, { session: "other", tool: "plan_step" }, old => old!.replace("[ ] Report", "[x] Report"));
  await waitFor(() => screen(h.widget()!).includes("2/4"));
  assert.match(screen(h.popup()), /2\/4 done/);
  h.plans.close();
  assert.equal(h.widget(), undefined);
  assert.equal(h.popup(), undefined);
});

test("stale UI saves are rejected under the lock even before the watcher fires; switching focus never re-targets the draft", async t => {
  const h = await live(t);
  const opened = h.plans.open(); await waitFor(() => !!h.popup());
  const ui = h.popup();
  ui.handleInput("e"); ui.handleInput("private draft");
  const changed = source.replace("Last line", "Other edits");
  await h.stores.change(key, { session: "other", tool: "edit" }, () => changed);
  ui.handleInput("\x13");
  await waitFor(() => /changed elsewhere/i.test(screen(ui)));
  assert.match(screen(ui), /private draft/);
  assert.equal(h.stores.read(key), changed);
  ui.handleInput("\x1b"); ui.handleInput("y");
  ui.handleInput("e"); ui.handleInput("different draft");
  h.memory.focus(key.replace("demo.md", "absent.md"));
  ui.handleInput("\x13");
  await waitFor(() => /changed elsewhere/i.test(screen(ui)));
  assert.equal(h.stores.read(key), changed);
  assert.equal(h.stores.read(h.memory.plan!), undefined);
  ui.close(); await opened;
});

test("a human save validates frontmatter, keeps the draft on errors and attributes the exact file to plan_edit", async t => {
  const h = await live(t);
  const opened = h.plans.open(); await waitFor(() => !!h.popup());
  const ui = h.popup();
  ui.handleInput("e"); ui.handleInput("\x1f");
  assert.doesNotMatch(screen(ui), /Last line/);
  ui.handleInput("invalid"); ui.handleInput("\x13");
  await waitFor(() => /Plan needs/.test(screen(ui)));
  assert.match(screen(ui), /invalid/);
  assert.equal(h.stores.read(key), source);
  ui.handleInput("\x1b"); ui.handleInput("y"); ui.handleInput("e");
  ui.handleInput("New paragraph"); ui.handleInput("\r"); ui.handleInput("\x13");
  await waitFor(() => /Saved/.test(screen(ui)));
  assert.equal(h.stores.read(key), source + "New paragraph\n");
  const log = execFileSync("git", ["-C", h.stores.repo("projects"), "log", "-1", "--format=%B", "--name-only"], { encoding: "utf8" });
  assert.match(log, /Tool: plan_edit/);
  assert.ok(log.includes(`Session: ${session}`));
  assert.ok(log.trim().endsWith(key.slice("projects/".length)));
  ui.close(); await opened;
});
