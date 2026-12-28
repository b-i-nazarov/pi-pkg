import { createEditToolDefinition, createWriteToolDefinition, type ExtensionAPI, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { isNote, starter, validate, vocabulary, vocabularyKey, type Catalog } from "./documents.ts";
import { nearby } from "./recall.ts";
import { hash, type Stores } from "./store.ts";

export class Versions {
  private pending = new Map<string, { key: string; digest: string }>();
  private known = new Map<string, string>();
  private notified = new Map<string, string>();
  private stores: Stores;
  constructor(stores: Stores) { this.stores = stores; }
  remember(key: string, text: string) {
    this.known.set(key, hash(text));
    this.notified.delete(key);
  }
  before(id: string, key: string) {
    const text = this.stores.read(key);
    if (text !== undefined) this.pending.set(id, { key, digest: hash(text) });
  }
  forget(id: string) { this.pending.delete(id); }
  after(event: ToolResultEvent) {
    const read = this.pending.get(event.toolCallId);
    this.forget(event.toolCallId);
    if (!read || event.isError) return;
    const text = this.stores.read(read.key);
    const result = event.content[0];
    if (text !== undefined && hash(text) === read.digest && result?.type === "text" && result.text === text) {
      this.remember(read.key, text);
    }
  }
  check(key: string, old: string | undefined) {
    if ((old === undefined ? undefined : hash(old)) !== this.known.get(key)) {
      throw new Error(`Stale or unread memory file: ${key}. Read its current full version before overwriting; use edit for targeted changes.`);
    }
  }
  changes() {
    const messages: string[] = [];
    for (const [key, digest] of this.known) {
      let version: string;
      try { const text = this.stores.read(key); version = text === undefined ? "deleted" : hash(text); }
      catch { version = "inaccessible"; }
      if (version === digest) this.notified.delete(key);
      else if (version !== this.notified.get(key)) {
        messages.push(`Memory changed: ${key} (${version.slice(0, 12)}); read again before relying on it.`);
        this.notified.set(key, version);
      }
    }
    return messages;
  }
}

interface GuardState {
  stores: Stores; versions: Versions; catalog: Catalog; session: string; ready: Promise<void>; signal: AbortSignal;
}

export function installGuards(pi: ExtensionAPI, state: GuardState, cwd: string) {
  const { stores, versions } = state;
  const write = createWriteToolDefinition(cwd);
  const edit = createEditToolDefinition(cwd);
  function checked(key: string, text: string) {
    const clean = text.replace(/\[h:[^\]\r\n]+\]/g, "");
    validate(key, clean, vocabulary(key === vocabularyKey ? clean : stores.read(vocabularyKey) ?? starter));
    return clean;
  }
  const tools = pi.getAllTools();
  const names = new Set(tools.map(tool => tool.name));
  if (names.has("write")) pi.registerTool({ ...write,
    async execute(id, params, signal, update, ctx) {
      if (!stores.contains(params.path, ctx.cwd)) return write.execute(id, params, signal, update, ctx);
      await state.ready;
      const key = stores.locate(params.path, ctx.cwd)!;
      const cancel = signal ? AbortSignal.any([signal, state.signal]) : state.signal;
      let created = false;
      const text = await stores.change(key, { session: state.session, tool: "write", signal: cancel }, old => {
        versions.check(key, old);
        created = old === undefined;
        return checked(key, params.content);
      });
      versions.remember(key, text);
      let hint = "";
      if (created && isNote(key) && !cancel.aborted) {
        try { hint = nearby(state.catalog, key); } catch { /* optional hint, write already committed */ }
      }
      return { content: [{ type: "text", text: `Successfully wrote to ${params.path}${hint}` }], details: undefined };
    },
  });
  if (names.has("edit")) pi.registerTool({ ...edit,
    async execute(id, params, signal, update, ctx) {
      if (!stores.contains(params.path, ctx.cwd)) return edit.execute(id, params, signal, update, ctx);
      await state.ready;
      const key = stores.locate(params.path, ctx.cwd)!;
      const cancel = signal ? AbortSignal.any([signal, state.signal]) : state.signal;
      let result: Awaited<ReturnType<typeof edit.execute>>;
      const text = await stores.change(key, { session: state.session, tool: "edit", signal: cancel }, async old => {
        if (old === undefined) throw new Error(`Missing memory file: ${key}`);
        // Let Pi do matching, overlap checks and diff generation in memory. The
        // only physical write happens after validation, still under the lock.
        let next = old;
        const staged = createEditToolDefinition(ctx.cwd, { operations: {
          async access() {}, async readFile() { return Buffer.from(old); }, async writeFile(_file, value) { next = value; },
        } });
        result = await staged.execute(id, params, cancel, update, ctx);
        return checked(key, next);
      });
      versions.remember(key, text);
      return result!;
    },
  });
  return () => {
    // Pi has no unregisterTool. Re-register the exact built-in definitions.
    if (names.has("write")) pi.registerTool(write);
    if (names.has("edit")) pi.registerTool(edit);
  };
}
