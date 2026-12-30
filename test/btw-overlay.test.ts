import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider, type ImageContent } from "@earendil-works/pi-ai";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, visibleWidth, type TuiMouseEvent, type TUI } from "@earendil-works/pi-tui";
import { paste } from "../src/modules/btw/clipboard.ts";
import type { Question, Thread } from "../src/modules/btw/context.ts";
import { BtwOverlay } from "../src/modules/btw/overlay.ts";
import type { Update } from "../src/modules/btw/run.ts";

initTheme("dark");
const theme = { fg: (_: string, s: string) => s, bold: String } as unknown as Theme;
const keys = new KeybindingsManager({ ...TUI_KEYBINDINGS,
  "app.clipboard.pasteImage": { defaultKeys: "ctrl+v", description: "Paste" },
  "app.message.copy": { defaultKeys: "ctrl+x", description: "Copy" },
});
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const screenshot = () => paste({ getImage: async () => Buffer.from(png, "base64"), getText: async () => null });
const mouse = (type: TuiMouseEvent["type"], x: number, y: number, wheelDelta = 0): TuiMouseEvent => ({
  type, button: "left", x, y, wheelDelta, screenX: x + 70, screenY: y + 2, width: 72, height: 24, shift: false, ctrl: false, alt: false,
});
const paragraphs = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} · 文件`).join("\n\n");
function setup(input: ("text" | "image")[] = ["text", "image"], read = screenshot) {
  const model = fauxProvider({ models: [{ id: "observer", input }] }).getModel();
  const tui = { mode: "fullscreen", terminal: { rows: 30, columns: 148 }, requestRender() {} } as unknown as TUI;
  const thread: Thread = { provider: model.provider, draft: "Draft?", images: [], references: new Set(),
    turns: [{ question: "Question", imageCount: 0, answer: paragraphs }] };
  const sent: Question[] = [], copied: string[] = [];
  let update!: Update;
  let finish!: (answer: string) => void;
  const ui = new BtwOverlay(tui, theme, keys, { model, thinking: "off", prompt: "Draft?" }, thread, () => {}, (q, send) => {
    sent.push(q); update = send;
    return new Promise<string>(resolve => { finish = resolve; });
  }, { paste: read, copy: async text => { copied.push(text); } });
  ui.focused = true;
  const screen = (width = 72) => ui.render(width).map(stripTerminalSequences).join("\n");
  screen();
  return { ui, sent, thread, screen, copied, update: (s: string) => update(s, "Streaming"), finish: () => finish("Finished") };
}
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 150; i++) { if (check()) return; await delay(10); }
  assert.fail("Timed out waiting for popup");
}

test("fullscreen selection captures only the popup's plain text, even across wrapped rows and wide glyphs", async () => {
  const { ui, screen, copied } = setup();
  const lines = screen().split("\n");
  const y = lines.findIndex(line => line.includes("Paragraph 48"));
  assert.ok(y > 0);
  const start = lines[y]!.indexOf("文");
  assert.ok("capture" in ui.handleMouse(mouse("press", start + 1, y)));
  ui.handleMouse(mouse("drag", 84, y + 2));
  ui.handleMouse(mouse("release", 84, y + 2));
  assert.match(ui.render(72).join(""), /\x1b\[7m/);
  for (const type of ["press", "release", "click"] as const) ui.handleMouse(mouse(type, 3, 1));
  await delay(0);
  assert.equal(copied[0], "文件\n\nParagraph 49 · 文件");
  assert.doesNotMatch(copied[0]!, /│|\x1b|Draft/);
  ui.handleMouse(mouse("wheel", 3, 4, -1000));
  assert.match(screen(), /Question/);
  ui.handleInput("\x1bOQ"); ui.handleInput("\x1b[F"); ui.handleInput("\x18"); await delay(0);
  assert.equal(copied[1]?.trim(), "You");
});

test("hidden drafts cannot be submitted or pasted into a resize warning", async () => {
  const { ui, screen, sent, thread } = setup();
  assert.match(screen(15), /Resize/);
  ui.handleInput("\x16"); ui.handleInput("\r"); await delay(10);
  assert.equal(thread.images.length, 0); assert.equal(sent.length, 0);
  assert.match(screen(), /Draft/);
});

test("stream follows the bottom until scrolled, keeps selection stable, then restores the pinned editor", async () => {
  const { ui, screen, update, finish } = setup();
  ui.handleInput("\r"); await delay(0);
  update(paragraphs + "\n\nTAIL"); assert.match(screen(), /TAIL/);
  ui.handleInput("\x1b[5~");
  const scrolled = screen().split("\n").slice(3, -2);
  assert.ok(!scrolled.join("").includes("TAIL"));
  update(paragraphs + "\n\nTAIL\n\nmore\n\nmore");
  assert.deepEqual(screen().split("\n").slice(3, -2), scrolled);
  ui.handleMouse(mouse("wheel", 7, 6, 10000));
  assert.match(screen(), /TAIL/);
  finish(); await delay(0); assert.match(screen(), /Finished/);
  ui.handleInput("\x1b[200~multi\nline\x1b[201~");
  for (const width of [12, 22, 38, 72]) {
    ui.invalidate(); const rows = ui.render(width);
    assert.ok(rows.every(s => visibleWidth(s) <= width));
    assert.ok(rows.length <= 28);
  }
  assert.match(screen(), /multi.*\n.*line/);
});

test("a synthetic clipboard PNG becomes a removable, validated attachment only sent on Enter", async () => {
  const { ui, screen, thread, sent, finish } = setup();
  ui.handleInput("\x16"); await waitFor(() => thread.images.length === 1);
  assert.match(screen(), /\[1 ×\]/);
  assert.equal(sent.length, 0);
  ui.handleInput("\x12"); assert.equal(thread.images.length, 0);
  ui.handleInput("\x16"); await waitFor(() => thread.images.length === 1);
  ui.handleInput("\r"); await waitFor(() => sent.length === 1);
  assert.equal(sent[0]!.text, "Draft?"); assert.equal(sent[0]!.images[0]!.mimeType, "image/png");
  finish(); await delay(0);
  assert.equal(thread.images.length, 0); assert.equal(thread.draft, "");
  assert.doesNotMatch(JSON.stringify(thread.turns), /iVBOR/);
});

test("text-only models, clipboard errors and late pastes preserve the draft and never trigger a request", async () => {
  const first = setup(["text"]);
  first.ui.handleInput("\x16"); await waitFor(() => first.thread.images.length === 1);
  first.ui.handleInput("\r"); await delay(0);
  assert.match(first.screen(), /btw-model/); assert.equal(first.thread.draft, "Draft?");
  assert.equal(first.thread.images.length, 1); assert.equal(first.sent.length, 0);
  let resolve!: (value: ImageContent) => void;
  const late = setup(["text"], () => new Promise<ImageContent>(done => { resolve = done; }));
  late.ui.handleInput("\x16"); late.ui.close(); resolve(first.thread.images[0]!); await delay(0);
  assert.equal(late.thread.images.length, 0);
  const bad = setup(["text"], async () => { throw new Error("Clipboard unavailable"); });
  bad.ui.handleInput("\x16"); await delay(0);
  assert.match(bad.screen(), /Clipboard unavailable/); assert.equal(bad.thread.draft, "Draft?");
  assert.equal(bad.sent.length, 0);
});
