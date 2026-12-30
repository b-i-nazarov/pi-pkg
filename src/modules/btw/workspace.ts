import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expand } from "../agent-memory/store.ts";
import { clip, sanitize } from "./context.ts";

const privateName = /^(?:\.|node_modules$|vendor$|dist$|build$|coverage$|id_(?:rsa|ed25519)|.*(?:credential|secret|password|token)|auth\.json$|.*\.(?:pem|key|p12|pfx|jks|env|kdbx)$)/i;
const maxFile = 1024 * 1024;
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

// Only files from a fixed, ignore-aware listing can be opened. No model data is
// passed to a process, and paths supplied to read are never resolved independently.
export async function workspace(cwd: string, signal: AbortSignal) {
  const root = await realpath(cwd);
  const excluded = [getAgentDir(), expand(process.env.AGENT_MEMORY_REPO || process.env.AGENT_MEMORY_ROOT || "~/agent-memory")];
  if (root === dirname(root) || root === homedir() || excluded.some(dir => inside(dir, root))) {
    throw new Error("Open Pi in a project directory to search files.");
  }
  const rg = process.platform === "win32" ? "rg.exe" : "rg";
  const local = join(getAgentDir(), "bin", rg);
  const { stdout } = await promisify(execFile)(existsSync(local) ? local : rg,
    ["--no-config", "--files", "--null", "--no-follow", "--no-require-git", "--max-filesize", "1M"],
    { cwd: root, signal, timeout: 5000, maxBuffer: 4 * maxFile });
  const files = new Map<string, string>();
  for (const name of stdout.split("\0")) {
    if (!name || /[\x00-\x1f\ufffd]/.test(name) || name.split(sep).some(part => privateName.test(part))) continue;
    const file = resolve(root, name);
    if (inside(root, file) && !excluded.some(dir => inside(dir, file))) files.set(name.split(sep).join("/"), file);
  }

  async function read(key: string) {
    const file = files.get(key);
    if (!file || await realpath(file) !== file) throw new Error("Not an accessible project file");
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFile || await realpath(file) !== file) throw new Error("Unsafe or oversized file");
      const data = await handle.readFile({ signal });
      if (data.includes(0)) throw new Error("Not a text file");
      return data.toString("utf8");
    } finally { await handle.close(); }
  }
  return {
    async read(key: string, line = 1) {
      return (await read(key)).split("\n").slice(line - 1, line + 198).map((s, i) => `${line + i}: ${s}`).join("\n");
    },
    async search(query: string, prefix = "") {
      const needle = query.toLowerCase();
      const paths = [...files.keys()].filter(key => key.startsWith(prefix));
      const matches = paths.filter(key => key.toLowerCase().includes(needle)).slice(0, 30);
      let bytes = 0, count = 0;
      for (const key of paths) {
        signal.throwIfAborted();
        if (++count > 800 || bytes > 16 * maxFile || matches.length >= 40) {
          matches.push("Search truncated; narrow the path prefix.");
          break;
        }
        let source;
        try { source = await read(key); } catch { signal.throwIfAborted(); continue; }
        bytes += source.length;
        const lines = source.split("\n");
        for (let i = 0; i < lines.length && matches.length < 40; i++) {
          if (lines[i]!.toLowerCase().includes(needle)) matches.push(`${key}:${i + 1}: ${clip(sanitize(lines[i]!), 240)}`);
        }
      }
      return matches.join("\n") || "No matches.";
    },
  };
}
