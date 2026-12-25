import { getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor, Input, Markdown, ScrollView, SelectList, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth,
  type Component, type Focusable, type KeybindingsManager, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { parse, type Card } from "./documents.ts";
import { owner, parseSteps } from "./projects.ts";
import { errorText } from "./store.ts";

const safe = (value: string) => value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "�");
export function describePlan(key: string, source: string, session: string) {
  const { fields, body } = parse(source);
  const { steps } = parseSteps(body);
  const done = steps.filter(s => s.state === "x").length;
  return {
    key, source, session, title: replaceControlCharacters(fields.title || key.split("/").at(-1)!),
    subtitle: [fields.project, fields.status, fields.date].filter(Boolean).join(" · "),
    progress: `${done}/${steps.length}`, complete: !!steps.length && done === steps.length,
  };
}
export type PlanDocument = ReturnType<typeof describePlan>;

function markdown(source: string, session: string) {
  const { body, fields } = parse(safe(source));
  const { lines, steps } = parseSteps(body);
  const marks: Record<string, string> = { " ": "○", x: "✓", ">": "▶", "!": "!" };
  for (const [i, step] of steps.entries()) {
    const by = step.owner ? `  *(${step.owner === owner(session) ? "you" : `@${step.owner}`})*` : "";
    lines[step.index] = `- **${marks[step.state]} ${i + 1}.** ${step.label}${by}`;
  }
  const summary = fields.summary ? `> ${replaceControlCharacters(fields.summary)}` : "";
  const watch = fields.watch ? `**Watching:** ${replaceControlCharacters(fields.watch)}` : "";
  return [summary, lines.join("\n"), watch].filter(Boolean).join("\n\n");
}

interface Actions {
  done(): void;
  refresh(): void;
  plans(): Card[];
  select(key: string): PlanDocument;
  save(doc: PlanDocument, draft: string): Promise<void>;
}

interface Draft { base: PlanDocument; editor: Editor; initial: string; discard: boolean }
interface Picker { search: Input; plans: Card[]; list?: SelectList; height?: number }
interface Button { label: string; run: () => void }

export class PlanOverlay implements Component, Focusable {
  focused = false;
  capturesViewportInput = true;
  private tui: TUI;
  private theme: Theme;
  private keys: KeybindingsManager;
  private actions: Actions;
  private doc?: PlanDocument;
  private picker?: Picker;
  private draft?: Draft;
  private saving = false;
  private closed = false;
  private notice = "";
  private md = new Markdown("", 0, 0, getMarkdownTheme());
  private scroll = new ScrollView(this.md, { overscroll: "contain" });
  private buttons: { start: number; end: number; run: () => void }[] = [];
  private editorRows = 0;
  private width = 0;
  private previewRows = 0;
  private contentRows = 0;
  private readonly redraw = () => this.tui.requestRender();

  constructor(tui: TUI, theme: Theme, keys: KeybindingsManager, actions: Actions, doc?: PlanDocument, list = false) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.actions = actions;
    this.update(doc);
    if (!doc || list) this.choose();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.actions.done();
  }
  dispose() { this.closed = true; }
  invalidate() {
    this.md.invalidate();
    this.picker?.search.invalidate();
    this.picker?.list?.invalidate();
    this.draft?.editor.invalidate();
  }
  update(doc?: PlanDocument, error = "") {
    if (this.closed) return;
    if (this.doc?.key !== doc?.key && !this.draft) this.scroll.scrollToStart();
    this.doc = doc;
    if (!this.draft) {
      this.md.setText(doc ? markdown(doc.source, doc.session) : "");
      this.notice = error;
    }
    this.redraw();
  }
  private choose() {
    try {
      const plans = this.actions.plans().sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || b.key.localeCompare(a.key));
      const search = new Input({ prompt: "Find  ", placeholder: "Title, project or path", placeholderStyle: s => this.theme.fg("dim", s) });
      this.picker = { plans, search };
      this.notice = "";
    } catch (error) { this.notice = errorText(error); }
    this.redraw();
  }
  private select(key: string) {
    try {
      const doc = this.actions.select(key);
      this.picker = undefined;
      this.update(doc);
    } catch (error) { this.notice = errorText(error); }
    this.redraw();
  }
  private edit() {
    if (!this.doc) return;
    const base = this.doc;
    if (safe(base.source) !== base.source) {
      this.notice = "Plan contains terminal control characters. Remove them before editing.";
      this.redraw();
      return;
    }
    const editor = new Editor(this.tui, { borderColor: s => this.theme.fg("border", s), selectList: getSelectListTheme() });
    editor.disableSubmit = true;
    editor.setText(base.source);
    this.draft = { base, editor, initial: editor.getText(), discard: false };
    editor.onChange = () => {
      this.notice = "";
      this.md.setText(markdown(editor.getExpandedText(), base.session));
    };
    this.notice = "";
    this.redraw();
  }
  private cancel() {
    if (this.draft) {
      if (this.draft.editor.getExpandedText() !== this.draft.initial) {
        this.draft.discard = !this.draft.discard;
        this.redraw();
      } else this.discard();
    } else if (this.picker && this.doc) {
      this.picker = undefined;
      this.notice = "";
      this.redraw();
    } else this.close();
  }
  private discard() {
    this.draft = undefined;
    this.actions.refresh();
  }
  private async save() {
    const draft = this.draft;
    if (!draft || this.saving) return;
    const value = draft.editor.getExpandedText();
    if (value === draft.initial) { this.discard(); return; }
    const source = draft.base.source.includes("\r\n") ? value.replaceAll("\n", "\r\n") : value;
    this.saving = true;
    this.redraw();
    try {
      await this.actions.save(draft.base, source);
      if (this.closed) return;
      this.discard();
      this.notice = "Saved";
    } catch (error) { this.notice = errorText(error); }
    finally { this.saving = false; if (!this.closed) this.redraw(); }
  }

  handleInput(data: string) {
    if (this.closed || this.saving) return;
    const keys = this.keys;
    if (keys.matches(data, "tui.select.cancel")) { this.cancel(); return; }
    if (!this.width && !this.draft?.discard) return;
    if (this.draft?.discard) {
      if (matchesKey(data, "y")) this.discard();
      else if (matchesKey(data, "n")) this.cancel();
    } else if (this.draft) {
      const editor = this.draft.editor;
      if (matchesKey(data, "ctrl+s")) void this.save();
      else if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
        // Keep pasted Markdown editable rather than inserting Pi's large-paste placeholder.
        editor.insertTextAtCursor(safe(data.slice(6, -6)));
      }
      else if (matchesKey(data, "enter")) editor.insertTextAtCursor("\n");
      else if (matchesKey(data, "tab")) editor.insertTextAtCursor("    ");
      else editor.handleInput(data);
    } else if (this.picker) {
      const picker = this.picker;
      if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down") || keys.matches(data, "tui.select.pageUp") ||
          keys.matches(data, "tui.select.pageDown") || keys.matches(data, "tui.select.confirm")) picker.list?.handleInput(data);
      else {
        const before = picker.search.getValue();
        picker.search.handleInput(data);
        if (before !== picker.search.getValue()) picker.list = undefined;
      }
    } else if (matchesKey(data, "e")) this.edit();
    else if (matchesKey(data, "l")) this.choose();
    else if (matchesKey(data, "r")) this.actions.refresh();
    else if (keys.matches(data, "tui.select.up")) this.scroll.scrollBy(-1);
    else if (keys.matches(data, "tui.select.down")) this.scroll.scrollBy(1);
    else if (keys.matches(data, "tui.select.pageUp")) this.scroll.scrollBy(-this.previewRows);
    else if (keys.matches(data, "tui.select.pageDown")) this.scroll.scrollBy(this.previewRows);
    else if (matchesKey(data, "home")) this.scroll.scrollToStart();
    else if (matchesKey(data, "end")) this.scroll.scrollToEnd();
    this.redraw();
  }

  handleMouse(event: TuiMouseEvent) {
    const handled = { handled: true };
    if (this.closed || this.saving || !this.width) return handled;
    if (event.type === "click" && event.button === "left" && event.y === 1) {
      this.buttons.find(b => event.x >= b.start && event.x < b.end)?.run();
      return handled;
    }
    if (this.draft?.discard) return handled;
    const local = { ...event, x: event.x - 2, y: event.y - 3, width: this.width };
    if (this.picker) {
      if (local.y === 0 && event.type !== "wheel") return this.picker.search.handleMouse(local);
      const result = this.picker.list?.handleMouse({ ...local, y: local.y - 1 });
      if (result || event.type === "wheel") return handled;
    } else if (this.draft && local.y >= 0 && local.y < this.editorRows) {
      const editor = this.draft.editor;
      if (event.type === "wheel") {
        // Editor scrolls with its caret. Move from the edge of the rendered
        // window so even the first wheel event advances the visible text.
        const delta = event.wheelDelta ?? 0;
        if (delta) {
          editor.handleMouse({ ...local, type: "click", button: "left", y: delta < 0 ? 1 : this.editorRows - 2 });
          for (let i = 0; i < Math.min(100, Math.abs(delta)); i++) editor.handleInput(delta < 0 ? "\x1b[A" : "\x1b[B");
        }
        return handled;
      }
      if (editor.handleMouse(local)) return handled;
    } else if (event.type === "wheel") {
      this.scroll.scrollBy(event.wheelDelta ?? 0);
      return handled;
    }
    return undefined;
  }

  private renderPicker(picker: Picker, height: number) {
    picker.search.focused = this.focused;
    if (!picker.list || picker.height !== height) {
      const selected = picker.list?.getSelectedItem()?.value ?? this.doc?.key;
      const words = picker.search.getValue().toLowerCase().split(/\s+/);
      const items = picker.plans.filter(c => words.every(w => `${c.title} ${c.key}`.toLowerCase().includes(w)))
        .map(c => ({ value: c.key, label: replaceControlCharacters(c.title),
          description: replaceControlCharacters([c.project, c.status, c.key.split("/").at(-1)?.match(/^\d{4}-\d{2}-\d{2}/)?.[0]].filter(Boolean).join(" · ")) }));
      picker.list = new SelectList(items, Math.max(1, height - 2), getSelectListTheme(), { maxPrimaryColumnWidth: 54 });
      picker.list.setSelectedIndex(items.findIndex(i => i.value === selected));
      picker.list.onSelect = item => this.select(item.value);
      picker.height = height;
    }
    return [...picker.search.render(this.width), ...(!picker.list.getSelectedItem()
      ? [this.theme.fg("dim", picker.plans.length ? "No matching plans" : "No saved plans yet")]
      : picker.list.render(this.width))];
  }

  private renderBody(height: number) {
    this.editorRows = 0;
    if (this.picker) return this.renderPicker(this.picker, height);
    const lines: string[] = [];
    if (this.draft) {
      const editor = this.draft.editor;
      editor.focused = this.focused && !this.draft.discard;
      lines.push(...editor.render(this.width));
      this.editorRows = lines.length;
      if (height > lines.length + 1) lines.push(this.theme.fg("dim", "Live preview"));
    }
    this.previewRows = Math.max(0, height - lines.length);
    if (!this.previewRows) return lines;
    const rendered = this.scroll.render(this.width);
    this.contentRows = rendered.length;
    this.scroll.updateLayout(rendered.length, this.previewRows, this.redraw);
    lines.push(...rendered.slice(this.scroll.scrollTop, this.scroll.scrollTop + this.previewRows));
    return lines;
  }

  private toolbar() {
    if (this.saving) return "Saving…";
    const cancel = () => this.cancel();
    const buttons: Button[] = this.draft?.discard ? [
      { label: "Keep editing", run: cancel }, { label: "Discard", run: () => this.discard() },
    ] : this.draft ? [
      { label: "Save", run: () => void this.save() }, { label: "Cancel", run: cancel },
    ] : this.picker ? [{ label: this.doc ? "Back" : "Close", run: cancel }] : [
      ...(this.doc ? [{ label: "Edit", run: () => this.edit() }] : []),
      { label: "Plans", run: () => this.choose() }, { label: "Close", run: cancel },
    ];
    let bar = "";
    for (const button of buttons) {
      const label = `[${button.label}]`;
      const start = 2 + visibleWidth(bar);
      this.buttons.push({ start, end: start + visibleWidth(label), run: button.run });
      bar += this.theme.fg("accent", label) + " ";
    }
    const detail = this.draft?.discard ? "Discard changes?" : this.draft ? "Markdown source" : this.picker ? "Choose a plan" :
      this.doc ? `${this.doc.progress} done · ${this.doc.subtitle}` : "Plan unavailable";
    return bar + this.theme.fg("muted", ` ${replaceControlCharacters(detail)}`);
  }

  private hint() {
    if (this.draft?.discard) return "Discard unsaved changes?  Y discard · N keep editing";
    if (this.draft && (this.draft.base.source !== this.doc?.source || this.draft.base.key !== this.doc?.key)) return "Changed elsewhere · Draft kept · Cancel to reload";
    if (this.notice) return replaceControlCharacters(this.notice);
    if (this.picker) return "↑↓ select · Enter open · Esc back";
    if (this.draft) return "Ctrl+S save · Esc cancel · Enter newline";
    const range = this.contentRows > this.previewRows ? `${this.scroll.scrollTop + 1}–${this.scroll.scrollTop + this.previewRows}/${this.contentRows} · ` : "";
    return `${range}E edit · L plans · R refresh · ↑↓ scroll · Esc close`;
  }

  render(width: number) {
    const rows = this.tui.terminal.rows;
    const height = Math.max(1, Math.min(rows - 2, Math.max(13, Math.floor(rows * 0.84))));
    this.buttons = [];
    if (width < 12 || height < (this.draft ? 13 : 9)) {
      this.width = 0;
      return [truncateToWidth(this.draft?.discard ? "Y discard · N keep" : "Resize to view plan · Esc back", width)];
    }
    this.width = width - 4;
    const border = (s: string) => this.theme.fg("border", s);
    const row = (s: string) => border("│ ") + truncateToWidth(s, this.width, "…", true) + border(" │");
    const rule = "─".repeat(width - 2);
    const bodyHeight = height - 6;
    const lines = this.renderBody(bodyHeight);
    const title = truncateToWidth(` ${this.picker ? "Plans" : this.draft?.base.title ?? this.doc?.title ?? "Plan"} `, width - 4);
    const hint = this.hint();
    const warning = this.draft?.discard || (this.notice && this.notice !== "Saved") || (this.draft && this.doc?.source !== this.draft.base.source);
    return [border("╭─") + this.theme.fg("accent", this.theme.bold(title)) + border("─".repeat(width - 3 - visibleWidth(title)) + "╮"),
      row(this.toolbar()), border(`├${rule}┤`), ...Array.from({ length: bodyHeight }, (_, i) => row(lines[i] ?? "")),
      border(`├${rule}┤`), row(this.theme.fg(warning ? "warning" : this.notice === "Saved" ? "success" : "dim", hint)), border(`╰${rule}╯`)];
  }
}
