import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { documentsAt, eligible, refs, tracking } from "./branches.ts";
import { starter, validate, vocabulary, vocabularyKey } from "./documents.ts";
import { RepoGit } from "./repo-git.ts";
import { hash, locked, plainFile, stat, Stores, stores, type Change } from "./store.ts";

class BranchConflict extends Error {}

const credential = /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{15,}|authorization\s*:\s*bearer\s+\S+|https?:\/\/[^/\s]+:[^/\s]+@|(?:api[_-]?key|secret|password|access[_-]?token)\s*[=:]\s*["']?[^\s"']{8,}/i;

/** The clone remains on main. Its ignored store paths are the working files
 * of exactly one device branch, never a second set of Git repositories. */
export class Repository extends Stores {
  readonly git: RepoGit;
  private get branch() { return `machine/${this.git.device}`; }
  private get local() { return `refs/heads/${this.branch}`; }
  private get remote() { return tracking + this.branch; }
  private get pending() { return `refs/agent-memory/${this.git.device}/pending`; }
  private get base() { return `refs/agent-memory/${this.git.device}/base`; }
  private get lock() { return join(this.git.meta, "agent-memory.lock"); }
  private initialized = false;
  private queued = false;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private controller = new AbortController();
  private last = "not fetched";
  private error = "";

  constructor(path: string) {
    super(path);
    if (!isAbsolute(path) && !path.startsWith("~/")) throw new Error("Use an absolute AGENT_MEMORY_REPO path or ~/...");
    this.git = new RepoGit(this.root);
  }

  override repo(name: string) {
    if (!stores.some(s => s === name)) throw new Error("Unknown memory store");
    this.git.checkDirectory();
    const dir = join(this.root, name);
    if (!stat(dir)?.isDirectory() || stat(join(dir, ".git"))) throw new Error(`Unsafe memory directory: ${name}`);
    return dir;
  }
  // Only validated Pi writes may become publishable commits. No stray-edit sweep.
  override async sweep() {}

  override async init() {
    await this.git.verify();
    await locked(this.lock, async () => {
      const identity = join(this.git.meta, "agent-memory-device");
      const prior = plainFile(identity);
      if (prior !== undefined && prior !== this.git.identity) throw new Error("Device or destination changed; use a fresh clone");
      if (await this.git.text(["ls-files", "--", ...stores])) throw new Error("main must not track device files");
      for (const name of stores) {
        const dir = join(this.root, name);
        if (!stat(dir)) mkdirSync(dir, { mode: 0o700 });
        this.repo(name);
      }
      if (!prior) writeFileSync(identity, this.git.identity, { flag: "wx", mode: 0o600 });
      try { await this.state(true); }
      catch (error) {
        // A conflict must stop publication, not prevent reading offline work.
        if (!(error instanceof BranchConflict)) throw error;
        this.error = error.message;
      }
      this.initialized = true;
    }, this.controller.signal);
  }

  private async ignored(paths: string[]) {
    if (!paths.length) return;
    const input = paths.join("\0") + "\0";
    const ignored = await this.git.raw(["check-ignore", "--stdin", "-z"], { input });
    if (ignored.toString() !== input) throw new Error("main must ignore device files");
  }

  private async restore(tip: string) {
    const missing: { key: string; text: string }[] = [];
    for await (const { path: key, text } of documentsAt(this.git, tip, "own", this.controller.signal)) {
      const old = this.read(key);
      if (old === undefined) missing.push({ key, text });
      else if (old !== text) throw new Error(`Memory conflict at ${key}; refusing to overwrite`);
    }
    await this.ignored(missing.map(m => m.key));
    for (const { key, text } of missing) {
      const path = this.path(key);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    }
  }

  private async update(commands: string[]) {
    await this.git.text(["update-ref", "--no-deref", "--stdin"], { input: commands.join("\n") + "\n" });
  }

  // The pending marker is advanced atomically with the device ref. Never push a
  // pre-existing local commit, or recreate a previously published deleted branch.
  private async state(restore = false) {
    const tips = await refs(this.git);
    if (!tips.has(tracking + "main")) throw new Error("Clone the repository with origin/main first");
    let local = tips.get(this.local), pending = tips.get(this.pending), base = tips.get(this.base);
    const remote = tips.get(this.remote);
    if (pending && local === pending && remote === pending) {
      // The server accepted a push before a shutdown or lost response.
      await this.update([`delete ${this.pending} ${pending}`, ...(base ? [`delete ${this.base} ${base}`] : [])]);
      pending = base = undefined;
    }
    if (pending ? pending !== local || remote !== base : base || (local && local !== remote)) {
      throw new BranchConflict(`Conflict on ${this.branch}; inspect local and fetched commits. No merge or force push.`);
    }
    if (remote && !local) {
      await this.restore(remote);
      await this.update([`create ${this.local} ${remote}`]);
      local = remote;
      if (this.initialized) this.onCommit();
    } else if (restore && local) await this.restore(local);
    return { local, pending, base };
  }

  private async record(key: string, next: string, change: Change, state: Awaited<ReturnType<Repository["state"]>>) {
    const { local, pending } = state;
    const dir = mkdtempSync(join(this.git.meta, "memory-index-"));
    const index = join(dir, "index");
    try {
      await this.git.text(["read-tree", local ?? "--empty"], { index });
      const blob = await this.git.text(["hash-object", "-w", "--stdin"], { input: next });
      await this.git.text(["update-index", "--add", "--cacheinfo", "100644", blob, key], { index });
      const tree = await this.git.text(["write-tree"], { index });
      const message = `${change.tool} ${key}\n\nSession: ${this.sessionLabel(change.session)}`;
      const commit = await this.git.text(["commit-tree", tree, ...(local ? ["-p", local] : []), "-m", message]);
      change.signal?.throwIfAborted();
      this.controller.signal.throwIfAborted();
      await this.update([local ? `update ${this.local} ${commit} ${local}` : `create ${this.local} ${commit}`,
        pending ? `update ${this.pending} ${commit} ${pending}` : `create ${this.pending} ${commit}`,
        ...(local && !pending ? [`create ${this.base} ${local}`] : [])]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  override async change(key: string, change: Change, build: (current: string | undefined) => Promise<string> | string) {
    if (!this.initialized || !eligible(key)) throw new Error("Only supported Markdown memory paths may be published");
    const signal = change.signal ? AbortSignal.any([this.controller.signal, change.signal]) : this.controller.signal;
    return locked(this.lock, async () => {
      await this.git.verify();
      const state = await this.state();
      await this.ignored([key]);
      const old = this.read(key);
      const entry = state.local ? await this.git.text(["ls-tree", state.local, "--", key]) : "";
      const oid = old === undefined ? undefined : await this.git.text(["hash-object", "--stdin"], { input: old });
      if (entry.split(/\s/)[2] !== oid) throw new Error(`Uncommitted memory edits at ${key}; reconcile before writing`);
      const result = await this.apply(key, { ...change, signal }, old, async current => {
        const next = (await build(current)).replace(/\[h:[^\]\r\n]+\]/g, "");
        if (credential.test(`${key}\n${next}`)) throw new Error("Possible credential; refusing to publish memory");
        if (key.startsWith("journal/")) {
          if (change.tool !== "journal_add" || current !== undefined) throw new Error("Use journal_add for journal entries");
        } else validate(key, next, vocabulary(key === vocabularyKey ? next : this.read(vocabularyKey) ?? starter));
        return next;
      }, next => this.record(key, next, change, state));
      if (result !== old) {
        this.onCommit();
        this.schedule();
      }
      return result;
    }, signal);
  }

  override sessionLabel(session: string) { return hash(session).slice(0, 16); }

  start() {
    if (!this.initialized || this.timer || this.controller.signal.aborted) return;
    this.timer = setInterval(() => this.schedule(), 5 * 60_000);
    this.timer.unref();
    this.schedule();
  }
  close() {
    clearInterval(this.timer);
    this.controller.abort();
  }
  idle() { return this.running ?? Promise.resolve(); }
  warning() { return this.error; }
  status() {
    return `Repository: ${this.git.device ? this.branch : "not initialized"} · ${this.last}${this.running ? " · syncing" : ""}${this.error ? `\n${this.error}` : ""}`;
  }
  schedule() {
    if (!this.initialized || this.controller.signal.aborted) return;
    this.queued = true;
    if (this.running) return;
    this.running = this.drain().finally(() => { this.running = undefined; });
  }
  private async drain() {
    const signal = this.controller.signal;
    while (this.queued && !signal.aborted) {
      this.queued = false;
      let phase = "fetch";
      try {
        await locked(join(this.git.meta, "agent-memory-sync.lock"), async () => {
          // Readers and offline writes can proceed during a slow fetch. Only the
          // short publication transaction serializes with device ref updates.
          await this.git.transfer(undefined, signal);
          phase = "reconciliation";
          await locked(this.lock, async () => {
            const { pending, base } = await this.state();
            if (!pending) return;
            phase = "push";
            await this.git.transfer(pending, signal);
            await this.update([base ? `update ${this.remote} ${pending} ${base}` : `create ${this.remote} ${pending}`,
              `delete ${this.pending} ${pending}`, ...(base ? [`delete ${this.base} ${base}`] : [])]);
          }, signal);
        }, signal);
        this.last = `synced ${new Date().toISOString()}`;
        this.error = "";
      } catch (error) {
        if (!signal.aborted) this.error = error instanceof BranchConflict
          ? error.message : `Memory ${phase} failed; using cached branches. Local commits retained. Check connectivity and the private origin.`;
      }
    }
  }

  override async history(key: string, session: string) {
    this.path(key);
    const log = await this.git.text(["log", "-8", "--format=%h %s%x1f%B%x00", this.local, "--", key]);
    return log.split("\0").filter(item => item.trim() && !item.includes(`Session: ${this.sessionLabel(session)}\n`))
      .map(item => item.split("\x1f")[0]!.trim()).slice(0, 3);
  }
}
