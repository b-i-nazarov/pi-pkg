import { realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { card, isNote, isPlan, isStatus, matchesFilters } from "./documents.ts";
import type { RecallInput } from "./recall.ts";
import { expand, gitEnv, maxBytes, run, stat } from "./store.ts";

interface Blob { path: string; oid: string; size: number }
interface Reference { key: string; location: string }

// Pin the Git directory explicitly: a missing clone must never select a parent's
// repository. Block lazy fetches on both older and newer versions of Git.
function reader(directory: string, root: string, signal: AbortSignal) {
  const dir = expand(directory);
  const meta = join(dir, ".git");
  if ((!isAbsolute(directory) && !directory.startsWith("~/")) || dir === root ||
    dir.startsWith(root + sep) || root.startsWith(dir + sep) ||
    !stat(meta)?.isDirectory() || realpathSync(meta) !== meta) throw new Error("Invalid mirror directory");
  const env = { ...gitEnv(), GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" };
  return async (args: string[], input?: string) => {
    const command = run("git", ["--no-pager", "--no-replace-objects", `--git-dir=${meta}`, "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: dir, env, signal, encoding: "buffer", maxBuffer: 8 * maxBytes, killSignal: "SIGKILL" });
    // A failed or cancelled cat-file may close its pipe before consuming the batch.
    command.child.stdin?.on("error", () => {}).end(input);
    return (await command).stdout;
  };
}

type Git = ReturnType<typeof reader>;
async function fetchedTips(git: Git) {
  const refs = await git(["for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/remotes/origin"]);
  const devices: [string, string][] = [];
  let main: string | undefined;
  for (const row of refs.toString().split("\n")) {
    const [ref, oid] = row.split(" ");
    if (ref === "origin/main") main = oid;
    else if (ref && oid && /^origin\/machine\/[a-z0-9][a-z0-9_-]{0,47}$/.test(ref)) devices.push([ref, oid]);
  }
  if (!main) throw new Error("Missing origin/main");
  return [["origin/main", main] as const, ...devices];
}

function eligible(path: string, shared: boolean) {
  if (path.length > 320 || /[\x00-\x1f\x7f\\\uFFFD]/.test(path) || path.split("/").some(part => part.startsWith("."))) return false;
  if (shared) return path.startsWith("shared/") && isNote(path.slice(7));
  return isNote(path) || isPlan(path) || isStatus(path) || /^journal\/\d{4}\/\d{2}\/\d{2}\/[^/]+\.md$/.test(path);
}

// Only ask for eligible, regular blobs. Bound both the input and output of cat-file.
function* batches(tree: Buffer, shared: boolean) {
  let batch: Blob[] = [], bytes = 0;
  for (const row of tree.toString().split("\0")) {
    const match = /^100644 blob ([0-9a-f]+) +(\d+)\t(.+)$/.exec(row);
    if (!match || Number(match[2]) > maxBytes || !eligible(match[3]!, shared)) continue;
    const size = Number(match[2]);
    if (bytes + size > 4 * maxBytes || batch.length >= 512) {
      yield batch;
      batch = []; bytes = 0;
    }
    batch.push({ path: match[3]!, oid: match[1]!, size });
    bytes += size;
  }
  if (batch.length) yield batch;
}

async function* documents(git: Git, tip: string, shared: boolean) {
  const folders = shared ? ["shared/knowledge", "shared/memory"] : ["knowledge", "memory", "projects", "journal"];
  const tree = await git(["ls-tree", "-rlz", tip, "--", ...folders]);
  for (const batch of batches(tree, shared)) {
    const data = await git(["cat-file", "--batch"], batch.map(b => b.oid + "\n").join(""));
    let offset = 0;
    for (const { path, oid, size } of batch) {
      const header = data.indexOf(10, offset);
      if (header < 0 || data.toString("ascii", offset, header) !== `${oid} blob ${size}`) throw new Error("Invalid blob");
      offset = header + 1;
      const text = data.toString("utf8", offset, offset + size);
      offset += size + 1;
      if (!/[\0\uFFFD]/.test(text)) yield { path, oid, text };
    }
  }
}

export class Mirror {
  private directory: string;
  private root: string;
  private last = "not queried";
  constructor(root: string, directory: string) {
    this.root = root;
    this.directory = directory;
  }
  status() { return `Mirror: ${this.directory} (read-only, last fetched; ${this.last})`; }

  async search(input: RecallInput, parent: AbortSignal) {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(3000)]);
    const hits: Reference[] = [];
    const queries = input.queries?.map(q => q.trim().toLowerCase()) ?? [];
    try {
      signal.throwIfAborted();
      const git = reader(this.directory, this.root, signal);
      const tips = await fetchedTips(git);
      for (const [ref, tip] of tips) {
        for await (const { path, oid, text } of documents(git, tip, ref === "origin/main")) {
          if (queries.length) {
            const lower = text.toLowerCase();
            if (!queries.some(q => lower.includes(q))) continue;
          }
          if ((input.kind || input.tags?.length) && !matchesFilters(card(path, text), input)) continue;
          const location = `${ref}:${path}`;
          hits.push({ location, key: `mirror:${oid}:${location}` });
        }
      }
      signal.throwIfAborted();
      this.last = `${tips.length} fetched tip(s)`;
      return hits;
    } catch {
      parent.throwIfAborted();
      this.last = signal.aborted ? "timed out" : "unavailable";
      return undefined;
    }
  }
}
