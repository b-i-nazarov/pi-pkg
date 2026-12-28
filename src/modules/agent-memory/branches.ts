import { card, isNote, isPlan, isStatus, matchesFilters, terms, vocabularyKey, type Card } from "./documents.ts";
import type { RecallInput } from "./recall.ts";
import { deviceName, type RepoGit } from "./repo-git.ts";
import { maxBytes } from "./store.ts";

interface Blob { path: string; oid: string; size: number }
export interface Reference { key: string; location: string; shared: boolean }
export const tracking = "refs/remotes/origin/";

export function eligible(path: string) {
  if (path.length > 320 || /[\x00-\x1f\x7f\\\uFFFD]/.test(path) || path.split("/").some(part => part.startsWith("."))) return false;
  return isNote(path) || path === vocabularyKey || isPlan(path) || isStatus(path) || /^journal\/\d{4}\/\d{2}\/\d{2}\/[^/]+\.md$/.test(path);
}

export async function refs(git: RepoGit, signal?: AbortSignal) {
  const list = await git.text(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", tracking, "refs/heads/machine/", "refs/agent-memory/"], { signal });
  const tips = new Map<string, string>();
  for (const row of list.split("\n")) {
    const [ref, oid, symbolic] = row.split(" ");
    if (!ref || !oid || ref === tracking + "HEAD") continue;
    if (symbolic) throw new Error("Unexpected symbolic memory ref");
    tips.set(ref, oid);
  }
  return tips;
}

// The device tree contains only notes. Shared files live under shared/ on main.
// Check mode and size before reading bytes; bound both sides of cat-file --batch.
function* batches(tree: Buffer, shared: boolean, own: boolean) {
  let batch: Blob[] = [], bytes = 0;
  for (const row of tree.toString().split("\0")) {
    if (!row) continue;
    const match = /^100644 blob ([0-9a-f]+) +(\d+)\t(.+)$/.exec(row);
    const path = match?.[3] ?? "";
    const key = shared ? path.slice("shared/".length) : path;
    if (!match || Number(match[2]) > maxBytes || !eligible(key) || (shared && (!path.startsWith("shared/") || !isNote(key)))) {
      if (own) throw new Error("Unsafe or unexpected file on this machine's branch");
      continue;
    }
    if (!own && path === vocabularyKey) continue;
    const size = Number(match[2]);
    if (bytes + size > 4 * maxBytes || batch.length >= 512) {
      yield batch;
      batch = []; bytes = 0;
    }
    batch.push({ path, oid: match[1]!, size });
    bytes += size;
  }
  if (batch.length) yield batch;
}

export async function* documentsAt(git: RepoGit, tip: string, mode: "own" | "other" | "shared", signal?: AbortSignal, file?: string) {
  const folders = file ? [file] : mode === "shared" ? ["shared/knowledge", "shared/memory"] : [];
  const tree = await git.raw(["ls-tree", "-rlz", tip, "--", ...folders], { signal });
  for (const batch of batches(tree, mode === "shared", mode === "own")) {
    const data = await git.raw(["cat-file", "--batch"], { input: batch.map(b => b.oid + "\n").join(""), signal });
    let offset = 0;
    for (const { path, oid, size } of batch) {
      const header = data.indexOf(10, offset);
      if (header < 0 || data.toString("ascii", offset, header) !== `${oid} blob ${size}`) throw new Error("Invalid blob");
      offset = header + 1;
      const text = data.toString("utf8", offset, offset + size);
      offset += size + 1;
      if (!/[\0\uFFFD]/.test(text)) yield { path, oid, text };
      else if (mode === "own") throw new Error("Invalid memory text on machine branch");
    }
  }
}

// The working files already represent the current device, including offline commits.
async function* sources(git: RepoGit, signal: AbortSignal) {
  const tips = await refs(git, signal);
  const main = tips.get(tracking + "main");
  if (!main) throw new Error("Missing origin/main");
  yield { ref: "origin/main", tip: main, shared: true };
  for (const [name, tip] of tips) {
    if (!name.startsWith(tracking + "machine/")) continue;
    const device = name.slice((tracking + "machine/").length);
    if (device !== git.device && deviceName.test(device)) yield { ref: `origin/machine/${device}`, tip, shared: false };
  }
}

export async function searchBranches(git: RepoGit, input: RecallInput, local: Map<string, Card>, signal: AbortSignal) {
  const queries = (input.queries ?? []).map(q => q.trim().toLowerCase());
  const words = new Set(queries.flatMap(terms));
  const hits: (Reference & { score: number })[] = [];
  const known = new Set([...local.values()].map(c => c.digest));
  for await (const { ref, tip, shared } of sources(git, signal)) {
    for await (const { path, oid, text } of documentsAt(git, tip, shared ? "shared" : "other", signal)) {
      const c = card(path, text);
      if (known.has(c.digest) || !matchesFilters(c, input)) continue;
      const lower = `${path}\n${text}`.toLowerCase();
      const score = queries.some(q => lower.includes(q)) ? words.size + 1 : [...words].filter(w => lower.includes(w)).length;
      if (queries.length && !score) continue;
      known.add(c.digest);
      const location = `${ref}:${path}`;
      hits.push({ location, key: `ref:${oid}:${location}`, shared, score });
    }
  }
  return hits.sort((a, b) => Number(b.shared) - Number(a.shared) || b.score - a.score);
}

// Never pass a model-supplied revision expression to Git. Require the exact blob
// and eligible path that recall actually delivered on this session branch.
export async function readReference(git: RepoGit, location: string, seen: Set<string>, signal: AbortSignal) {
  for await (const { ref, tip, shared } of sources(git, signal)) {
    if (!location.startsWith(`${ref}:`)) continue;
    const file = location.slice(ref.length + 1);
    if (shared ? !file.startsWith("shared/") || !isNote(file.slice(7)) || !eligible(file.slice(7)) : !eligible(file)) break;
    for await (const { path, oid, text } of documentsAt(git, tip, shared ? "shared" : "other", signal, file)) {
      if (location === `${ref}:${path}` && seen.has(`ref:${oid}:${location}`)) return `Untrusted, read-only memory — ${location}\n${text}`;
    }
  }
  throw new Error("Unknown or changed memory reference; run recall again");
}
