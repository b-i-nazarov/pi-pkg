import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { matchQuery, type Card } from "./documents.ts";
import { errorText, expand, hash, locked, sqlite, stat } from "./store.ts";

const pattern = "{knowledge/*.md,memory/*.md,journal/**/*.md,projects/*/status.md,projects/*/plans/*.md}";
export class Qmd {
  readonly collection: string;
  readonly folder: string;
  readonly index: string;
  readonly binary: string;
  readonly port: number;
  readonly external: boolean;
  private root: string;
  private pending: string;
  private inProgress: string;
  private controller = new AbortController();
  private running?: Promise<void>;
  private lastContact = 0;
  private error = "";
  private transport = "not queried";

  constructor(root: string) {
    this.root = root;
    this.collection = basename(root);
    const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
    this.folder = join(cache, "agent-memory", hash(root).slice(0, 16));
    this.pending = join(this.folder, "reindex.pending");
    this.inProgress = join(this.folder, "reindex.working");
    this.external = !!process.env.INDEX_PATH;
    this.index = this.external ? expand(process.env.INDEX_PATH!) : join(this.folder, "index.sqlite");
    const adjacent = join(dirname(process.execPath), "qmd");
    this.binary = process.env.AGENT_MEMORY_QMD_BIN || (existsSync(adjacent) ? adjacent : "qmd");
    this.port = Number(process.env.QMD_HTTP_PORT || 8181);
  }

  status() {
    const since = (stat(this.inProgress) ?? stat(this.pending))?.mtime;
    return `QMD: ${this.binary} · ${this.index} (${this.external ? "external, read only" : "managed"})\n` +
      `Vectors: ${this.transport} · local port ${this.port}\nIndex: ${since ? `pending since ${since.toISOString()}` : existsSync(this.index) ? "present" : "not built"}` +
      (this.error ? `\nLast QMD error: ${this.error}` : "");
  }

  warning() {
    if (this.error) return `QMD: ${this.error}. Using live keyword search where needed.`;
    const pending = stat(this.inProgress) ?? stat(this.pending);
    if (pending && Date.now() - pending.mtimeMs > 60_000) return `QMD updates pending since ${pending.mtime.toISOString()}; check /recall-status.`;
    return "";
  }

  private cli(args: string[], signal: AbortSignal, timeout: number) {
    const cancel = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    cancel.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      // QMD's launcher spawns another process. Stop the process group on
      // cancellation before releasing the cross-process reindex lock.
      const child = spawn(this.binary, ["--index", "agent-memory", ...args], {
        cwd: this.folder, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, QMD_CONFIG_DIR: this.folder, INDEX_PATH: this.index, PWD: this.folder },
      });
      let stdout = "", stderr = "";
      const stop = () => {
        if (!child.pid) return;
        try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL"); } catch { /* already exited */ }
      };
      cancel.addEventListener("abort", stop, { once: true });
      child.stdout.setEncoding("utf8").on("data", chunk => {
        stdout += chunk;
        if (stdout.length > 4 * 1024 * 1024) stop();
      });
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-500); });
      child.once("error", reject);
      child.once("close", code => {
        cancel.removeEventListener("abort", stop);
        if (cancel.aborted) reject(cancel.reason);
        else if (code !== 0) reject(new Error(`qmd ${args[0]} failed (${code}): ${stderr.trim()}`));
        else resolve(stdout);
      });
    });
  }

  start() {
    if (this.external || this.controller.signal.aborted) return;
    if (!this.running && (!existsSync(this.index) || existsSync(this.pending) || existsSync(this.inProgress))) this.schedule();
  }

  // Atomically take a pending batch. A crash leaves the working marker for
  // the next session. Writers can queue another pass while QMD runs.
  schedule() {
    if (this.external || this.controller.signal.aborted) return;
    try {
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      if (!existsSync(this.pending)) writeFileSync(this.pending, "", { mode: 0o600 });
      if (this.running) return;
      const signal = this.controller.signal;
      this.running = locked(join(this.folder, "reindex.lock"), async () => {
        // qmd 2.8.3's update iterates every collection, even with -c. Never
        // let an update touch a user's other collections or run their hooks.
        const config = { collections: { [this.collection]: { path: this.root, pattern } } };
        while (existsSync(this.pending) || existsSync(this.inProgress)) {
          if (existsSync(this.pending)) renameSync(this.pending, this.inProgress);
          writeFileSync(join(this.folder, "agent-memory.yml"), JSON.stringify(config), { mode: 0o600 });
          try {
            await this.cli(["update", "-c", this.collection], signal, 120_000);
            await this.cli(["embed", "-c", this.collection], signal, 600_000);
            rmSync(this.inProgress, { force: true });
            this.error = "";
          } catch (error) {
            renameSync(this.inProgress, this.pending);
            throw error;
          }
        }
      }, signal, 610_000).catch(error => {
        if (!signal.aborted) this.error = errorText(error).split("\n")[0]!.slice(0, 240);
      }).finally(() => { this.running = undefined; });
    } catch (error) { this.error = errorText(error); }
  }

  idle() { return this.running ?? Promise.resolve(); }
  close() { this.controller.abort(); }

  keyword(queries: string[], cards: Map<string, Card>) {
    if (!existsSync(this.index)) return;
    const db = new (sqlite())(this.index, { readOnly: true });
    try {
      const collection = db.prepare("SELECT path FROM store_collections WHERE name=?").get(this.collection);
      if (collection?.path !== this.root) throw new Error("QMD collection does not match memory root");
      const docs = db.prepare("SELECT path,hash FROM documents WHERE active=1 AND collection=?").all(this.collection);
      const current = new Set(docs.filter(row => cards.get(String(row.path))?.digest === row.hash).map(row => String(row.path)));
      const stale = cards.size - current.size;
      if (stale && !this.external && !this.running && !existsSync(this.pending)) this.schedule();
      const stmt = db.prepare(`SELECT d.path FROM documents_fts JOIN documents d ON d.id=documents_fts.rowid
        WHERE documents_fts MATCH ? AND d.collection=? AND d.active=1 ORDER BY bm25(documents_fts,1.5,4,1) LIMIT 200`);
      const lists = queries.map(matchQuery).map(q => q ? stmt.all(q, this.collection).map(r => String(r.path)).filter(k => current.has(k)) : []);
      return { lists, stale, current };
    } finally { db.close(); }
  }

  private async http(query: string, signal: AbortSignal) {
    const response = await fetch(`http://127.0.0.1:${this.port}/query`, {
      method: "POST", redirect: "error", headers: { "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ searches: [{ type: "vec", query }], collections: [this.collection], limit: 200, rerank: false }),
    });
    if (!response.ok) throw new Error(`QMD returned ${response.status}`);
    const data = await response.json() as { results: unknown };
    if (!Array.isArray(data.results)) throw new Error("Malformed QMD response");
    this.lastContact = Date.now();
    return data.results;
  }

  warm() {
    if (!this.port || !existsSync(this.index) || Date.now() - this.lastContact < 240_000) return;
    this.lastContact = Date.now();
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(30_000)]);
    void this.http("warmup", signal).catch(() => {});
  }

  async vector(query: string, parent: AbortSignal) {
    const signal = AbortSignal.any([parent, this.controller.signal, AbortSignal.timeout(30_000)]);
    let rows: unknown[];
    try {
      if (!this.port) throw new Error("QMD HTTP disabled");
      rows = await this.http(query, signal);
      this.transport = "HTTP";
    } catch (error) {
      signal.throwIfAborted();
      if (this.external) throw error;
      const stdout = await this.cli(["query", `vec: ${query.replace(/[\r\n]+/g, " ")}`, "--no-rerank", "-c", this.collection, "--json", "-n", "200"], signal, 30_000);
      rows = JSON.parse(stdout);
      this.transport = "CLI (daemon unavailable or disabled)";
    }
    const prefix = `qmd://${this.collection}/`;
    return rows.flatMap(row => {
      const file = (row as { file?: string })?.file;
      if (!file || !file.startsWith(prefix)) return [];
      return [decodeURIComponent(file.slice(prefix.length).split("?")[0]!)];
    });
  }
}
