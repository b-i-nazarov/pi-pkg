import { copyToClipboard, getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor, Markdown, ScrollView, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth,
  type Component, type Focusable, type KeybindingsManager, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { paste, prepareImages } from "./clipboard.ts";
import type { Question, Thread } from "./context.ts";
import type { Update } from "./run.ts";
import { Selection } from "./selection.ts";
import { modelKey, type Choice } from "./settings.ts";

const clean = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "�");
type Ask = (request: Question, update: Update, signal: AbortSignal) => Promise<string>;
const clipboard = { paste, copy: copyToClipboard };

export class BtwOverlay implements Component, Focusable {
  focused = false;
  capturesViewportInput = true;
  private tui: TUI;
  private theme: Theme;
  private keys: KeybindingsManager;
  private choice: Choice;
  private chat: Thread;
  private done: () => void;
  private ask: Ask;
  private clipboard: typeof clipboard;
  private editor: Editor;
  private md = new Markdown("", 0, 0, getMarkdownTheme());
  private scroll = new ScrollView(this.md, { overscroll: "contain", follow: "end" });
  private closed = false;
  private running?: AbortController;
  private pasting = false;
  private notice = "";
  private status = "";
  private selection?: Selection;
  private dragging = false;
  private lines: readonly string[] = [];
  private width = 0;
  private editorY = 0;
  private imageY = -1;
  private readonly redraw = () => { if (!this.closed) this.tui.requestRender(); };

  constructor(tui: TUI, theme: Theme, keys: KeybindingsManager, choice: Choice, chat: Thread,
    done: () => void, ask: Ask, actions = clipboard) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.choice = choice;
    this.chat = chat;
    this.done = done;
    this.ask = ask;
    this.clipboard = actions;
    this.editor = new Editor(tui, { borderColor: s => theme.fg("border", s), selectList: getSelectListTheme() });
    this.editor.disableSubmit = true;
    this.editor.setText(clean(chat.draft));
    this.editor.onChange = () => {
      this.notice = "";
      chat.draft = this.editor.getExpandedText();
    };
    this.refresh();
  }

  invalidate() { this.md.invalidate(); this.editor.invalidate(); }
  dispose() { this.closed = true; this.running?.abort(); }
  close() {
    if (this.closed) return;
    this.dispose();
    this.done();
  }
  private refresh(partial?: string) {
    const turns = this.chat.turns.map(t => `**You${t.imageCount ? ` · ${t.imageCount} image(s)` : ""}**\n\n${t.question}\n\n**BTW**\n\n${t.answer}`);
    if (partial !== undefined) turns.push(`**You**\n\n${this.chat.draft}\n\n**BTW**\n\n${partial}`);
    this.md.setText(clean(turns.join("\n\n---\n\n") || "Ask about the main agent’s progress, plan or files. Nothing is sent until you press Enter."));
    this.redraw();
  }
  private async send() {
    const text = this.editor.getExpandedText().trim();
    if (!text && !this.chat.images.length) return;
    this.notice = "";
    this.status = "Preparing…";
    const controller = this.running = new AbortController();
    const { signal } = controller;
    this.scroll.scrollToEnd();
    this.refresh("");
    try {
      const images = await prepareImages(this.chat.images, this.choice);
      signal.throwIfAborted();
      const answer = await this.ask({ text, images }, (partial, status) => {
        if (signal.aborted || this.running !== controller) return;
        this.status = status;
        this.refresh(partial);
      }, signal);
      signal.throwIfAborted();
      this.chat.turns.push({ question: text, answer, imageCount: images.length });
      this.chat.images = [];
      this.editor.setText("");
      this.chat.draft = "";
    } catch (error) {
      this.notice = signal.aborted ? "Cancelled · draft kept" : error instanceof Error ? error.message : "BTW failed · draft kept";
    } finally {
      this.running = undefined;
      this.status = "";
      if (!this.closed) this.refresh();
    }
  }
  private async paste() {
    this.pasting = true;
    this.notice = "Reading clipboard…";
    this.redraw();
    try {
      const value = await this.clipboard.paste();
      if (this.closed) return;
      this.notice = "";
      if (typeof value === "string") this.editor.insertTextAtCursor(clean(value));
      else if (this.chat.images.length >= 4) this.notice = "Up to four images per message.";
      else this.chat.images.push(value);
    } catch (error) { this.notice = error instanceof Error ? error.message : "Paste failed"; }
    finally { this.pasting = false; this.redraw(); }
  }
  private async copy() {
    const text = this.selection?.text() ?? this.chat.turns.at(-1)?.answer;
    if (!text) return;
    try { await this.clipboard.copy(clean(text)); this.notice = "Copied"; this.selection = undefined; }
    catch { this.notice = "Clipboard copy failed"; }
    this.redraw();
  }

  private moveSelection(data: string) {
    const selection = this.selection!;
    const { row, col } = selection.cursor;
    if (matchesKey(data, "space")) selection.anchor = selection.cursor;
    else if (matchesKey(data, "up")) selection.move(row - 1, col);
    else if (matchesKey(data, "down")) selection.move(row + 1, col);
    else if (matchesKey(data, "left")) selection.move(row, col - 1);
    else if (matchesKey(data, "right")) selection.move(row, Math.min(this.width - 1, col + 1));
    else if (matchesKey(data, "home")) selection.move(row, 0);
    else if (matchesKey(data, "end")) selection.move(row, this.width - 1);
    else return;
    const next = selection.cursor.row;
    if (next < this.scroll.scrollTop) this.scroll.scrollTo(next);
    if (next >= this.scroll.scrollTop + this.scroll.viewportHeight) this.scroll.scrollTo(next - this.scroll.viewportHeight + 1);
  }

  handleInput(data: string) {
    if (this.closed) return;
    const keys = this.keys;
    if (keys.matches(data, "tui.select.cancel")) {
      if (this.selection) this.selection = undefined;
      else if (this.running) this.running.abort();
      else return this.close();
    } else if (!this.width) return;
    else if (keys.matches(data, "app.message.copy")) void this.copy();
    else if (matchesKey(data, "f2")) {
      this.selection = this.selection || !this.lines.length ? undefined : new Selection(this.lines, { row: this.scroll.scrollTop, col: 0 });
    } else if (keys.matches(data, "tui.select.pageUp")) this.scroll.scrollBy(-this.scroll.viewportHeight);
    else if (keys.matches(data, "tui.select.pageDown")) this.scroll.scrollBy(this.scroll.viewportHeight);
    else if (this.selection) this.moveSelection(data);
    else if (!this.running && !this.pasting) {
      if (keys.matches(data, "app.clipboard.pasteImage")) void this.paste();
      else if (matchesKey(data, "ctrl+r") && this.chat.images.length) { this.chat.images.pop(); this.notice = ""; }
      else if (keys.matches(data, "tui.input.submit")) void this.send();
      else if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) this.editor.insertTextAtCursor(clean(data.slice(6, -6)));
      else this.editor.handleInput(data);
    }
    this.redraw();
  }

  handleMouse(event: TuiMouseEvent) {
    const handled = { handled: true, render: true };
    if (this.closed || !this.width) return handled;
    const x = event.x - 2, y = event.y - 3;
    if (event.type === "wheel") { this.scroll.scrollBy(event.wheelDelta ?? 0); return handled; }
    if (event.type === "press") this.dragging = false;
    if (this.dragging && this.selection && (event.type === "drag" || event.type === "release")) {
      if (event.type === "release") this.dragging = false;
      if (y < 0) this.scroll.scrollBy(-1);
      if (y >= this.scroll.viewportHeight) this.scroll.scrollBy(1);
      this.selection.move(this.scroll.scrollTop + Math.max(0, Math.min(this.scroll.viewportHeight - 1, y)), Math.min(x, this.width - 1));
      return handled;
    }
    if (event.button !== "left") return handled;
    if (event.type === "press" && y >= 0 && y < this.scroll.viewportHeight && x >= 0 && x < this.width) {
      const row = this.scroll.scrollTop + y;
      if (row < this.lines.length) {
        this.dragging = true;
        this.selection = new Selection(this.lines, { row, col: x });
        return { capture: true, focus: true };
      }
    }
    if (event.type !== "click") return handled;
    if (event.y >= 3 && y < this.scroll.viewportHeight) this.selection = undefined;
    else if (event.y === 1 && x >= 0 && x < 6) void this.copy();
    else if (event.y === 1 && x >= 7 && x < 14) this.close();
    else if (event.y === this.imageY && !this.running && !this.pasting && x >= 0 && x < this.chat.images.length * 6) {
      this.chat.images.splice(Math.floor(x / 6), 1);
      this.notice = "";
    } else if (event.y >= this.editorY && !this.running) {
      this.selection = undefined;
      this.editor.handleMouse({ ...event, x, y: event.y - this.editorY, width: this.width });
    }
    return handled;
  }

  render(width: number) {
    const height = Math.floor(this.tui.terminal.rows * 0.9);
    if (this.width !== width - 4) this.selection = undefined;
    if (width < 22 || height < 14) {
      this.width = 0;
      return [truncateToWidth("Resize to view BTW · Esc close", width)];
    }
    this.width = width - 4;
    const theme = this.theme;
    const border = (s: string) => theme.fg("border", s);
    const row = (s: string) => border("│ ") + truncateToWidth(s, this.width, "…", true) + border(" │");
    const text = (s: string) => replaceControlCharacters(s);
    const title = truncateToWidth(` BTW · ${text(modelKey(this.choice.model))} · ${this.choice.thinking} `, width - 4);
    const copy = this.keys.getKeys("app.message.copy")[0] ?? "Copy";
    const pasteKey = this.keys.getKeys("app.clipboard.pasteImage")[0] ?? "Paste";
    const hint = this.selection ? `Arrows extend · Space anchor · ${copy} copy · Esc back` :
      this.running ? "Esc cancel" : `Enter send · ${pasteKey} paste · F2 select · Esc close`;
    this.editor.focused = this.focused && !this.running && !this.selection;
    const editor = this.running ? [] : this.editor.render(this.width);
    const attachments = this.running ? [] : this.chat.images.map((_, i) => `[${i + 1} ×] `);
    this.editorY = height - 2 - editor.length;
    this.imageY = attachments.length ? this.editorY - 1 : -1;
    const size = Math.max(1, this.editorY - 3 - Number(!!attachments.length));
    this.lines = this.selection?.lines ?? this.scroll.render(this.width);
    this.scroll.updateLayout(this.lines.length, size, this.redraw);
    const top = this.scroll.scrollTop;
    const range = this.lines.length > size ? ` ${top + 1}–${top + size}/${this.lines.length}` : "";
    const toolbar = theme.fg("accent", "[Copy] [Close]") + theme.fg("muted", range + " " + text(this.status));
    return [border("╭─") + theme.fg("accent", theme.bold(title)) + border("─".repeat(width - 3 - visibleWidth(title)) + "╮"),
      row(toolbar), border(`├${"─".repeat(width - 2)}┤`),
      ...Array.from({ length: size }, (_, i) => row(this.selection?.highlight(i + top) ?? this.lines[i + top] ?? "")),
      ...(attachments.length ? [row(theme.fg("accent", attachments.join("")) + " Ctrl+R remove")] : []), ...editor.map(row),
      row(theme.fg(this.notice ? "warning" : "dim", text(this.notice || hint))), border(`╰${"─".repeat(width - 2)}╯`)];
  }
}
