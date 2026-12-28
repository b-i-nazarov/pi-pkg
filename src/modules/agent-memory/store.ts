import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const stores = ["journal", "memory", "knowledge", "projects"] as const;
export const maxBytes = 1024 * 1024;
export const run = promisify(execFile);
export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export function sqlite() {
  // Load only for the opt-in module, not when using web search alone.
  const db = process.getBuiltinModule?.("node:sqlite")?.DatabaseSync;
  if (!db) throw new Error("agent-memory needs Node.js with node:sqlite");
  return db;
}
export const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });

export function expand(path: string, cwd = process.cwd()) {
  if (path.startsWith("file://")) return resolve(fileURLToPath(path));
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path);
}

function within(root: string, path: string) {
  return root === path || path.startsWith(root + sep);
}

// Follow even dangling links in parent components: a new file outside the root
// must not silently target a store (or a repository's Git metadata).
function destination(path: string, depth = 0): string {
  if (depth > 32) throw new Error("Too many symlinks");
  let parent = path;
  while (!stat(parent)) {
    if (parent === dirname(parent)) return path;
    parent = dirname(parent);
  }
  if (stat(parent)?.isSymbolicLink()) {
    return destination(resolve(dirname(parent), readlinkSync(parent), relative(parent, path)), depth + 1);
  }
  return resolve(realpathSync(parent), relative(parent, path));
}

export function plainFile(path: string) {
  const info = stat(path);
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1) throw new Error(`Not a regular, unlinked file: ${path}`);
  if (info.size > maxBytes) throw new Error("Memory files must be at most 1 MiB");
  const content = readFileSync(path, "utf8");
  if (content.includes("\0") || content.includes("\uFFFD")) throw new Error("Expected UTF-8 memory text");
  return content;
}

// Never wait synchronously for a lock: a parallel tool in this process may hold it.
export async function locked<T>(file: string, work: () => Promise<T>, signal?: AbortSignal, waitMs = 30_000) {
  const info = stat(file);
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Unsafe memory lock");
  const db = new (sqlite())(file);
  const until = Date.now() + waitMs;
  try {
    db.exec("PRAGMA busy_timeout=0");
    for (;;) {
      signal?.throwIfAborted();
      try { db.exec("BEGIN EXCLUSIVE"); break; }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= until) throw error;
        await delay(2 + Math.random() * 8, undefined, { signal });
      }
    }
    return await work();
  } finally {
    // No rows to commit. Closing also releases the lock on process death.
    db.close();
  }
}

export function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
}

async function git(repo: string, ...args: string[]) {
  const env = gitEnv();
  const until = Date.now() + 3000;
  for (;;) {
    try {
      const { stdout } = await run("git", ["--literal-pathspecs", `--git-dir=${join(repo, ".git")}`, `--work-tree=${repo}`,
        "-c", "user.name=pi agent-memory",
        "-c", "user.email=agent-memory@localhost", "-c", "commit.gpgSign=false", "-c", "core.fsmonitor=false",
        "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args], {
        cwd: repo, env,
        timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      if (Date.now() >= until || !errorText(error).includes("index.lock")) throw error;
      await delay(40);
    }
  }
}

function atomic(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.memory-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export interface Change { session: string; tool: string; signal?: AbortSignal }

export class Stores {
  readonly root: string;
  onCommit = () => {};
  sessionLabel(session: string) { return session; }

  constructor(root = process.env.AGENT_MEMORY_ROOT || "~/agent-memory") {
    this.root = expand(root);
    if (this.root === homedir() || this.root === dirname(this.root)) throw new Error("Use a dedicated memory directory");
  }

  async init() {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (realpathSync(this.root) !== this.root) throw new Error("Use a physical memory root, not a symlink");
    if (stat(join(this.root, ".git"))) throw new Error("Use a dedicated memory root outside a Git checkout");
    await locked(join(this.root, ".init.lock"), async () => {
      const fresh: string[] = [];
      for (const name of stores) {
        const repo = join(this.root, name);
        const info = stat(repo);
        if (info && !info.isDirectory()) throw new Error(`Unsafe memory repo: ${repo}`);
        if (stat(join(repo, ".git"))) {
          this.repo(name);
          if ((await git(repo, "rev-parse", "--is-inside-work-tree")).trim() !== "true") throw new Error(`Invalid memory repo: ${repo}`);
        } else {
          if (info && readdirSync(repo).length) throw new Error(`Not an empty memory directory: ${repo}`);
          fresh.push(repo);
        }
      }
      await Promise.all(fresh.map(async repo => {
        mkdirSync(repo, { recursive: true, mode: 0o700 });
        await git(repo, "init", "-q", "-b", "main");
      }));
    });
  }

  repo(name: string) {
    if (!stores.some(s => s === name)) throw new Error("Unknown memory store");
    const repo = join(this.root, name);
    const meta = join(repo, ".git");
    if (!stat(meta)?.isDirectory() || realpathSync(meta) !== meta) throw new Error(`Unsafe Git directory: ${repo}`);
    return repo;
  }

  contains(path: string, cwd: string) {
    const file = expand(path, cwd);
    if (within(this.root, file)) return true;
    if (within(this.root, destination(file))) throw new Error("Use the real memory path, not a symlink");
    return false;
  }

  // Never fall through to the stock writer for an unsafe memory path.
  locate(path: string, cwd: string): string | undefined {
    if (!this.contains(path, cwd)) return;
    const file = expand(path, cwd);
    const key = relative(this.root, file);
    const [name, ...parts] = key.split(sep);
    if (!name || !parts.length || /[\x00-\x1f\\]/.test(key) || parts.some(s => s.startsWith("."))) {
      throw new Error("Invalid memory path; hidden files and .git are protected");
    }
    const repo = this.repo(name);
    let next = repo;
    for (const part of parts) {
      next = join(next, part);
      if (stat(next)?.isSymbolicLink()) throw new Error("Memory symlinks are not allowed");
    }
    return key;
  }

  path(key: string) {
    if (this.locate(key, this.root) !== key) throw new Error(`Invalid memory path: ${key}`);
    return join(this.root, key);
  }

  read(key: string) { return plainFile(this.path(key)); }

  private async commit(repo: string, file: string, change: Change, stray: boolean, fresh: boolean) {
    const session = change.session.replace(/[\r\n]/g, "");
    const message = `${stray ? "stray edit" : change.tool} ${file}\n\n${stray ? "Swept-By" : "Session"}: ${session}\nTool: ${change.tool}`;
    if (fresh) await git(repo, "add", "--intent-to-add", "--", file);
    try {
      await git(repo, "commit", "--only", "-q", "-m", message, "--", file);
    } catch (error) {
      // A timeout after Git moved HEAD isn't a failed write. Don't undo it.
      const last = await git(repo, "log", "-1", "--format=%B", "--", file).catch(() => "");
      if (last.trim() !== message || await git(repo, "status", "--porcelain", "--", file)) {
        if (fresh) await git(repo, "rm", "--cached", "-q", "--", file).catch(() => {});
        throw error;
      }
    }
    this.onCommit();
  }

  async change(key: string, change: Change, build: (current: string | undefined) => Promise<string> | string) {
    const target = this.path(key);
    const repo = this.repo(key.split("/")[0]!);
    const file = relative(repo, target);
    return locked(join(repo, ".git/agent-memory.lock"), async () => {
      const status = await git(repo, "status", "--porcelain=v1", "-z", "--", file);
      const old = this.read(key);
      if (status) {
        if (!status.startsWith("??") && !status.startsWith(" ")) throw new Error(`Resolve staged changes first: ${key}`);
        await this.commit(repo, file, change, true, status.startsWith("??"));
      }
      return this.apply(key, change, old, build, () => this.commit(repo, file, change, false, old === undefined));
    }, change.signal);
  }

  protected async apply(key: string, change: Change, old: string | undefined,
    build: (current: string | undefined) => Promise<string> | string, commit: (next: string) => Promise<void>) {
    const target = this.path(key);
    const next = (await build(old)).replace(/\[h:[^\]\r\n]+\]/g, "");
    if (Buffer.byteLength(next) > maxBytes || next.includes("\0") || next.includes("\uFFFD")) throw new Error("Expected memory text of at most 1 MiB");
    change.signal?.throwIfAborted();
    if (this.read(key) !== old) throw new Error(`Changed during edit: ${key}; read again`);
    if (old !== next) {
      atomic(target, next);
      try { await commit(next); }
      catch (error) {
        if (this.read(key) === next) {
          if (old === undefined) rmSync(target);
          else atomic(target, old);
        }
        throw error;
      }
    }
    return next;
  }

  async sweep(session: string, signal?: AbortSignal) {
    await Promise.all(stores.map(async name => {
      const repo = this.repo(name);
      await locked(join(repo, ".git/agent-memory.lock"), async () => {
        const rows = await git(repo, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all");
        for (const row of rows.split("\0")) {
          signal?.throwIfAborted();
          // Leave explicitly staged changes alone, even during a sweep.
          if (!/^(\?\?| [MD]) /.test(row)) continue;
          const file = row.slice(3);
          if (!file.endsWith(".md") || file.split("/").some(part => part.startsWith("."))) continue;
          const key = `${name}/${file}`;
          this.read(key); // Refuse links, binary data and oversized files.
          await this.commit(repo, file, { session, tool: "sweep" }, true, row.startsWith("??"));
        }
      }, signal);
    }));
  }

  async history(key: string, session: string) {
    const file = this.path(key);
    const repo = this.repo(key.split("/")[0]!);
    const log = await git(repo, "log", "-8", "--format=%h %s%x1f%B%x00", "--", relative(repo, file));
    return log.split("\0").filter(item => item.trim() && !item.includes(`Session: ${session}\n`))
      .map(item => item.split("\x1f")[0]!.trim()).slice(0, 3);
  }
}
