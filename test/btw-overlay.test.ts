import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider } from "@earendil-works/pi-ai";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, visibleWidth, type TuiMouseEvent, type TUI } from "@earendil-works/pi-tui";
import { DraftImages, paste } from "../src/modules/btw/clipboard.ts";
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
const screenshot = () => paste(false, { getImage: async () => Buffer.from(png, "base64"), getText: async () => null });
const mouse = (type: TuiMouseEvent["type"], x: number, y: number, wheelDelta = 0): TuiMouseEvent => ({
  type, button: "left", x, y, wheelDelta, screenX: x + 70, screenY: y + 2, width: 72, height: 24, shift: false, ctrl: false, alt: false,
});
const paragraphs = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} · 文件`).join("\n\n");
function setup(input: ("text" | "image")[] = ["text", "image"], read: typeof paste = screenshot, existing?: Thread) {
  const model = fauxProvider({ models: [{ id: "observer", input }] }).getModel();
  const tui = { mode: "fullscreen", getCopyOnSelect: () => false, terminal: { rows: 30, columns: 148 }, requestRender() {} } as unknown as TUI;
  const thread: Thread = existing ?? { provider: model.provider, draft: "Draft?", images: new DraftImages(), references: new Set(),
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
  return { ui, tui, sent, thread, screen, copied, update: (s: string) => update(s, "Streaming"), finish: () => finish("Finished") };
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
  assert.equal(copied.length, 0, "disabled copy-on-select waits for an explicit copy");
  for (const type of ["press", "release", "click"] as const) ui.handleMouse(mouse(type, 3, 1));
  await delay(0);
  assert.equal(copied[0], "文件\n\nParagraph 49 · 文件");
  assert.doesNotMatch(copied[0]!, /│|\x1b|Draft/);
  ui.handleMouse(mouse("wheel", 3, 4, -1000));
  assert.match(screen(), /Question/);
  ui.handleInput("\x1bOQ"); ui.handleInput("\x1b[F"); ui.handleInput("\x18"); await delay(0);
  assert.equal(copied[1]?.trim(), "You");
});

test("Cmd+C copies a popup selection or the last answer, and Ctrl+C only copies with a selection", async () => {
  const { ui, screen, copied, thread, sent } = setup();
  const cmdC = "\x1b[99;9u";
  ui.handleInput(cmdC); await delay(0);
  assert.deepEqual(copied, [paragraphs]);
  for (const key of [cmdC, "\x03"]) {
    ui.handleMouse(mouse("wheel", 3, 4, -1000));
    screen();
    ui.handleInput("\x1bOQ"); ui.handleInput("\x1b[F");
    ui.handleInput(key); await delay(0);
    assert.equal(copied.at(-1)?.trim(), "You");
  }
  assert.equal(copied.length, 3);
  assert.equal(thread.draft, "Draft?"); assert.equal(sent.length, 0);
  ui.handleInput("\x03"); ui.handleInput(cmdC);
  assert.equal(copied.length, 3, "Ctrl+C without selection still closes the popup");
});

test("fullscreen drag honors copy-on-select even when the terminal consumes Cmd+C", async () => {
  const { ui, tui, screen, copied } = setup();
  Object.assign(tui, { getCopyOnSelect: () => true });
  const lines = screen().split("\n");
  const y = lines.findIndex(line => line.includes("Paragraph 48"));
  const x = lines[y]!.indexOf("Paragraph");
  for (const type of ["press", "release", "click"] as const) ui.handleMouse(mouse(type, x, y));
  assert.equal(copied.length, 0, "a click alone must not change the clipboard");
  ui.handleMouse(mouse("press", x, y));
  ui.handleMouse(mouse("drag", x + 8, y));
  assert.equal(copied.length, 0);
  ui.handleMouse(mouse("release", x + 8, y)); await delay(0);
  assert.deepEqual(copied, ["Paragraph"]);
  ui.handleInput("\x1b[99;9u"); await delay(0);
  assert.deepEqual(copied, ["Paragraph", "Paragraph"], "a forwarded Cmd+C must not overwrite the selection with the full answer");
});

test("hidden drafts cannot be submitted or pasted into a resize warning", async () => {
  const { ui, screen, sent, thread } = setup();
  assert.match(screen(15), /Resize/);
  ui.handleInput("\x16"); ui.handleInput("\r"); await delay(10);
  assert.equal(thread.draft, "Draft?"); assert.equal(sent.length, 0);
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

test("terminal Cmd+V uses Pi's own large-paste marker and sends the expanded text only on Enter", async () => {
  const { ui, thread, sent, screen } = setup(["text"], async () => assert.fail("Unexpected clipboard read"));
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
  ui.handleInput("\x1b[200~" + lines.join("\r\n") + "\x1b[201~");
  assert.match(screen(), /\[paste #1 \+12 lines\]/);
  assert.equal(thread.draft, "Draft?" + lines.join("\n"));
  assert.equal(sent.length, 0);
  ui.handleInput("\r"); await waitFor(() => sent.length === 1);
  assert.equal(sent[0]!.text, thread.draft); assert.deepEqual(sent[0]!.images, []);
});

test("forwarded Cmd+V pastes text at the cursor; the configured image shortcut does not grab text", async () => {
  let reads = 0;
  const { ui, thread, screen, sent } = setup(["text"], cmd => paste(cmd, {
    getImage: async () => null,
    getText: async () => { reads++; return "first\r\nsecond\tline"; },
  }));
  ui.handleInput("\x16"); await waitFor(() => screen().includes("terminal paste"));
  assert.equal(reads, 0);
  ui.handleInput("\x1b[D"); ui.handleInput("\x1b[118;9u");
  await waitFor(() => thread.draft.includes("second"));
  assert.equal(thread.draft, "Draftfirst\nsecond    line?");
  assert.equal(reads, 1); assert.equal(sent.length, 0);
});

test("clipboard screenshot inserts a private temp path, survives reopening and is removed after successful submission", async t => {
  const { ui, thread, sent, screen } = setup();
  t.after(() => thread.images.clear());
  ui.handleInput("\x16"); await waitFor(() => thread.draft.includes("pi-clipboard-"));
  const path = thread.draft.slice("Draft? ".length);
  assert.equal(dirname(path), tmpdir());
  assert.match(path, /pi-clipboard-[a-f0-9-]+\.png$/);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
  assert.equal(readFileSync(path).subarray(1, 4).toString(), "PNG");
  assert.doesNotMatch(screen(), /\[1 ×\]|Ctrl\+R remove/);
  assert.equal(sent.length, 0);
  ui.handleInput("?");
  ui.close(); assert.ok(existsSync(path));
  const next = setup(["text", "image"], screenshot, thread);
  next.ui.handleInput("\r"); await waitFor(() => next.sent.length === 1);
  assert.equal(next.sent[0]!.text, "Draft? " + path + "?");
  assert.equal(next.sent[0]!.images[0]!.mimeType, "image/png");
  next.finish(); await delay(0);
  assert.equal(thread.draft, ""); assert.equal(existsSync(path), false);
  assert.doesNotMatch(JSON.stringify(thread.turns), /iVBOR/);
});

test("undoing a screenshot paste excludes it from the request and cleans up the unused file", async t => {
  const { ui, sent, thread, finish } = setup(["text"]);
  t.after(() => thread.images.clear());
  ui.handleInput("\x16"); await waitFor(() => thread.draft.includes("pi-clipboard-"));
  const path = thread.draft.slice("Draft? ".length);
  ui.handleInput("\x1f"); assert.equal(thread.draft, "Draft?");
  ui.handleInput("\r"); await waitFor(() => sent.length === 1);
  assert.deepEqual(sent[0]!.images, []);
  finish(); await delay(0); assert.equal(existsSync(path), false);
});

test("Finder paths win over image previews, insert together at the cursor, and originals are never removed", async t => {
  const dir = mkdtempSync(join(tmpdir(), "btw-copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const image = join(dir, "pasted photo.png"), notes = join(dir, "notes.txt");
  writeFileSync(image, Buffer.from(png, "base64")); writeFileSync(notes, "text content");
  const { ui, sent, thread, finish } = setup(["text", "image"], cmd => paste(cmd, {
    getFilePaths: async () => [notes, image],
    getImage: async () => assert.fail("Unexpected preview read"),
    getText: async () => assert.fail("Unexpected text read"),
  }));
  ui.handleInput("\x1b[D"); ui.handleInput("\x16");
  await waitFor(() => thread.draft.includes(notes));
  assert.equal(thread.draft, "Draft " + notes + "\n" + image + " ?");
  assert.equal(sent.length, 0);
  ui.handleInput("\r"); await waitFor(() => sent.length === 1);
  assert.equal(sent[0]!.images.length, 1);
  assert.equal(sent[0]!.text, thread.draft);
  finish(); await delay(0);
  assert.equal(readFileSync(image, "base64"), png);
  assert.equal(readFileSync(notes, "utf8"), "text content");
  ui.handleInput("\x1b[200~ " + image + "\x1b[201~");
  ui.handleInput("\r"); await waitFor(() => sent.length === 2);
  assert.deepEqual(sent[1]!.images, [], "pasting path-like text alone must not grant file access");
});

test("references use draft order and never send a deleted path that prefixes another filename", async t => {
  const dir = mkdtempSync(join(tmpdir(), "btw-prefix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const short = join(dir, "a.png"), long = short + " copy.png";
  const second = Buffer.concat([Buffer.from(png, "base64"), Buffer.from([0])]);
  writeFileSync(short, Buffer.from(png, "base64")); writeFileSync(long, second);
  const images = new DraftImages();
  images.insert({ paths: [short, long] }, "");
  const model = fauxProvider({ models: [{ id: "side", input: ["text", "image"] }] }).getModel();
  const prepare = (question: string) => images.prepare(question, { model, prompt: "", thinking: "off" }, new AbortController().signal);
  assert.deepEqual((await prepare(long + ", then " + short + "?")).map(i => i.data), [second.toString("base64"), png]);
  assert.deepEqual((await prepare(long)).map(i => i.data), [second.toString("base64")]);
  assert.deepEqual(await prepare(short + ".bak"), []);
  writeFileSync(long, "changed"); await assert.rejects(prepare(long), /changed/);
});

test("discarding a draft only removes its own temporary images, not replacements", t => {
  const images = new DraftImages();
  const screenshot = { png: Buffer.from(png, "base64") };
  const first = images.insert(screenshot, "")[0]!;
  const second = images.insert(screenshot, first)[0]!;
  t.after(() => { for (const path of [first, second, first + ".old"]) rmSync(path, { force: true }); });
  renameSync(first, first + ".old");
  writeFileSync(first, "replacement");
  images.clear();
  assert.equal(readFileSync(first, "utf8"), "replacement");
  assert.equal(existsSync(second), false);
});

test("text-only model, invalid clipboard and late paste preserve the draft and never trigger a request", async t => {
  const first = setup(["text"]);
  t.after(() => first.thread.images.clear());
  first.ui.handleInput("\x16"); await waitFor(() => first.thread.draft.includes("pi-clipboard-"));
  const draft = first.thread.draft;
  first.ui.handleInput("\r"); await waitFor(() => first.screen().includes("btw-model"));
  assert.equal(first.thread.draft, draft); assert.equal(first.sent.length, 0);
  let resolve!: (value: { png: Buffer }) => void;
  const late = setup(["text"], () => new Promise<{ png: Buffer }>(done => { resolve = done; }));
  late.ui.handleInput("\x16"); late.ui.close(); resolve({ png: Buffer.from(png, "base64") }); await delay(0);
  assert.equal(late.thread.draft, "Draft?");
  const bad = setup(["text"], cmd => paste(cmd, {
    getFilePaths: async () => ["/tmp/bad\nname"], getText: async () => null, getImage: async () => null,
  }));
  bad.ui.handleInput("\x16"); await delay(0);
  assert.match(bad.screen(), /Invalid clipboard/); assert.equal(bad.thread.draft, "Draft?");
  assert.equal(bad.sent.length, 0);
});
