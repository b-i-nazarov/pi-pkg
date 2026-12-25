import { unwatchFile, watchFile } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MouseRegion, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isPlan, validate, type Catalog, type Vocabulary } from "./documents.ts";
import { describePlan, PlanOverlay, type PlanDocument } from "./plan-overlay.ts";
import { errorText, type Stores } from "./store.ts";

const widget = "pi-pkg:agent-memory:plan";
interface PlanSession {
  plan?: string;
  stores: Stores;
  catalog: Catalog;
  session: string;
  signal: AbortSignal;
  ready: Promise<void>;
  vocabulary(): Vocabulary;
  focus(key: string): void;
}

/** One UI per interactive session. Never use a model's read token to save a human draft, or vice versa. */
export class PlanUI {
  private memory: PlanSession;
  private ctx: ExtensionContext;
  private document?: PlanDocument;
  private watched?: string;
  private overlay?: PlanOverlay;
  private opening = false;

  constructor(memory: PlanSession, ctx: ExtensionContext) {
    this.memory = memory;
    this.ctx = ctx;
  }

  private load(key: string) {
    if (!isPlan(key)) throw new Error("Not a plan path");
    const source = this.memory.stores.read(key);
    if (source === undefined) throw new Error("Plan no longer exists");
    return describePlan(key, source, this.memory.session);
  }

  private refresh = () => {
    if (this.memory.signal.aborted) return;
    const key = this.memory.plan;
    let doc: PlanDocument | undefined;
    let error = "";
    try { if (key) doc = this.load(key); }
    catch (cause) { error = errorText(cause); }
    this.document = doc;
    this.overlay?.update(doc, error);
    if (!key) {
      this.ctx.ui.setWidget(widget, undefined);
      return;
    }
    const title = doc?.title ?? "Unavailable · choose another";
    this.ctx.ui.setWidget(widget, (tui, theme) => {
      let end = 0;
      return new MouseRegion({
        invalidate() {},
        render(width) {
          const prefix = theme.fg("accent", theme.bold(" /plan "));
          const count = doc ? theme.fg(doc.complete ? "success" : "muted", `  ${doc.progress}`) : "";
          const space = Math.max(0, width - visibleWidth(prefix + count));
          const line = truncateToWidth(prefix + truncateToWidth(title, space) + count, width);
          end = visibleWidth(line);
          return [line];
        },
      }, event => {
        if (event.type !== "click" || event.button !== "left" || event.x >= end) return;
        if (!tui.hasOverlay()) void this.open();
        return { handled: true };
      });
    }, { placement: "belowEditor" });
  };

  bind() {
    if (this.watched) unwatchFile(this.watched, this.refresh);
    this.watched = undefined;
    const key = this.memory.plan;
    if (key && isPlan(key)) {
      try {
        this.watched = this.memory.stores.path(key);
        // Atomic renames replace the inode, so watch the path, not an open file.
        watchFile(this.watched, { persistent: false, interval: 750 }, this.refresh);
      } catch { /* refresh shows a missing or unsafe plan without breaking focus */ }
    }
    this.refresh();
  }

  private async save(doc: PlanDocument, source: string) {
    const { stores, signal, session } = this.memory;
    await stores.change(doc.key, { session, signal, tool: "plan_edit" }, current => {
      if (this.memory.plan !== doc.key || current !== doc.source) {
        throw new Error("Plan changed elsewhere. Draft kept; cancel to load the current version.");
      }
      validate(doc.key, source, this.memory.vocabulary());
      return source;
    });
  }

  async open(list = false) {
    if (this.opening || this.memory.signal.aborted) return;
    this.opening = true;
    try {
      await this.memory.ready;
      if (this.memory.signal.aborted) return;
      this.refresh();
      await this.ctx.ui.custom<void>((tui, theme, keys, done) => {
        const overlay = new PlanOverlay(tui, theme, keys, {
          done, refresh: this.refresh,
          plans: () => [...this.memory.catalog.refresh().values()].filter(c => isPlan(c.key)),
          select: key => {
            const doc = this.load(key);
            if (key !== this.memory.plan) this.memory.focus(key);
            return doc;
          },
          save: (doc, draft) => this.save(doc, draft),
        }, this.document, list);
        this.overlay = overlay;
        return overlay;
      }, { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 48, margin: 1 } });
    } catch (error) {
      if (!this.memory.signal.aborted) this.ctx.ui.notify(`Plan: ${errorText(error)}`, "error");
    } finally {
      this.overlay = undefined;
      this.opening = false;
    }
  }

  close() {
    if (this.watched) unwatchFile(this.watched, this.refresh);
    this.overlay?.close();
    this.ctx.ui.setWidget(widget, undefined);
  }
}
