import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { hash, plainFile, sqlite, stat, Stores, stores } from "./store.ts";

export const vocabularyKey = "knowledge/TAGS.md";
export const starter = `# Memory vocabulary

Keep meanings concise. Triggers are optional: bash: regex, tool: name, path: substring.

## Kinds

| Kind | Meaning |
| --- | --- |
| gotcha | A trap and its fix |
| convention | A rule or preference |
| procedure | A tested sequence of steps |
| decision | A choice and its rationale |
| result | A measurement and its method |
| reference | A reference to an authoritative source |

## Tags

| Tag | Meaning | Triggers |
| --- | --- | --- |
| pi | Pi extensions and settings | \`path: /.pi/agent/\` |
| agent-memory | Shared memory | |
| git | Version control | \`bash: \\bgit\\s+(commit\\|merge\\|push\\|rebase)\\b\` |
| testing | Verification and regression tests | \`bash: \\bnpm (test\\|run check)\\b\` |
| build | Builds and dependencies | |
| deployment | Releases and deployments | |
| preferences | User preferences and agreements | |
| projects | Project context | |
`;

export interface Trigger { type: "bash" | "path" | "tool"; pattern: string }
export type Vocabulary = { kinds: Map<string, string>; tags: Map<string, string>; triggers: Map<string, Trigger[]> };
export function vocabulary(text: string): Vocabulary {
  const kinds = new Map([["fact", "Memory fact"], ["plan", "Project plan"], ["status", "Project status"], ["journal", "Journal entry"]]);
  const tags = new Map<string, string>();
  const triggers = new Map<string, Trigger[]>();
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    if (/^#+ /.test(line)) section = /\bkinds?\b/i.test(line) ? "kind" : "tag";
    if (!line.trim().startsWith("|")) continue;
    const [name, meaning, rules = ""] = line.trim().slice(1).split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, "|").replace(/`/g, ""));
    if (!name || !meaning || /^:?-+:?$/.test(name)) continue;
    if (/^(kind|tag)$/i.test(name)) { section = name.toLowerCase(); continue; }
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(name)) throw new Error(`Invalid vocabulary name: ${name}`);
    const map = section === "kind" ? kinds : tags;
    if (map.has(name) && map === tags) throw new Error(`Duplicate tag: ${name}`);
    map.set(name, meaning);
    if (map !== tags || !rules || /^[—–-]$/.test(rules)) continue;
    triggers.set(name, rules.split(/<br\s*\/?>/i).map(rule => {
      const match = /^(bash|path|tool):\s*(.+)$/.exec(rule.trim());
      if (!match) throw new Error(`Invalid trigger: ${rule}`);
      const pattern = match[2]!;
      if (match[1] === "bash") new RegExp(pattern);
      return { type: match[1] as Trigger["type"], pattern };
    }));
  }
  if (!tags.size || kinds.size === 4) throw new Error("TAGS.md requires Kind and Tag tables");
  return { kinds, tags, triggers };
}

export function describe(v: Vocabulary) {
  const entries = (map: Map<string, string>) => [...map].map(([k, meaning]) => `${k}: ${meaning}`).join("; ");
  return `Kinds: ${entries(v.kinds)}. Tags: ${entries(v.tags)}.`;
}

function unquote(value: string) {
  const s = value.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return String(JSON.parse(s)); } catch { return s.slice(1, -1); }
  }
  return s.replace(/^'(.*)'$/, "$1");
}

export function list(value = "") {
  return value.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
}

export function parse(text: string) {
  const fields: Record<string, string> = Object.create(null);
  const normalized = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  for (const line of match?.[1]?.split("\n") ?? []) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]!] = unquote(field[2]!);
  }
  return { fields, body: normalized.slice(match?.[0].length ?? 0) };
}

export const isNote = (key: string) => /^(knowledge|memory)\/[^/]+\.md$/.test(key) && key !== vocabularyKey;
export const isPlan = (key: string) => /^projects\/[^/]+\/plans\/[^/]+\.md$/.test(key);
export const isStatus = (key: string) => /^projects\/[^/]+\/status\.md$/.test(key);

export function validate(key: string, text: string, v: Vocabulary) {
  if (key === vocabularyKey) { vocabulary(text); return; }
  const { fields: f, body } = parse(text);
  if (isNote(key)) {
    if (key.startsWith("memory/") ? f.kind !== "fact" : !f.kind || !v.kinds.has(f.kind) || ["fact", "plan", "journal", "status"].includes(f.kind)) {
      throw new Error("Use kind: fact in memory/ and a knowledge kind from TAGS.md in knowledge/");
    }
    const tags = list(f.tags);
    if (tags.length < 1 || tags.length > 4 || tags.some(tag => !v.tags.has(tag)) || new Set(tags).size !== tags.length) {
      throw new Error("Use 1–4 distinct known tags from knowledge/TAGS.md");
    }
    if (!f.summary?.trim()) throw new Error("A note needs a summary");
    if (!/^## Source[ \t]*\n\s*[^#\s]/m.test(body)) throw new Error("Add a ## Source section with provenance");
  } else if (isStatus(key)) {
    if (f.kind !== "status" || !f.title?.trim() || !/^P[0-2]$/.test(f.priority ?? "") || !/^(active|blocked|paused|done)$/.test(f.state ?? "")) {
      throw new Error("status.md needs kind: status, title, priority P0–P2, and state active/blocked/paused/done");
    }
  } else if (isPlan(key)) {
    if (f.kind !== "plan" || !f.title || f.project !== key.split("/")[1] || !f.date || !f.status || !f.summary) {
      throw new Error("Plan needs kind: plan, title, matching project, date, status and summary");
    }
  } else if (!/^projects\/[^/]+\/.+/.test(key)) {
    throw new Error("Use journal_add for journal entries; notes and facts must be top-level Markdown files");
  }
}

export interface Card {
  key: string; title: string; summary: string; kind: string; tags: string[]; digest: string;
  project?: string; status?: string; priority?: string; open?: string;
}
export function card(key: string, text: string): Card {
  const { fields: f, body } = parse(text);
  const journal = key.startsWith("journal/");
  return {
    key, digest: hash(text), tags: list(f.tags), kind: journal ? "journal" : f.kind ?? "unknown",
    title: (f.title || /^# (.+)$/m.exec(body)?.[1] || f.entry || basename(key, ".md")).slice(0, 240),
    summary: (f.summary || body.replace(/^# .+$/m, "").trim().split("\n")[0] || "").slice(0, 600),
    status: f.status || f.state, project: key.startsWith("projects/") ? key.split("/")[1] : f.project, priority: f.priority,
    open: body.split(/^## Open[ \t]*$/m)[1]?.split(/^#{1,2} /m)[0]?.match(/^[-*] (.+)/m)?.[1],
  };
}

export function matchesFilters(c: Card, { kind, tags }: { kind?: string; tags?: string[] }) {
  return (!kind || kind === c.kind) && (!tags?.length || tags.some(tag => c.tags.includes(tag)));
}

export function renderCard(c: Card) {
  return `- ${c.key} (${[c.kind, ...c.tags].join(", ")})\n  ${c.title}: ${c.summary}`;
}

// Only index the designed layouts; never walk evidence, Git directories or links.
function* documents(root: string, folder: string): Generator<string> {
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
    const key = `${folder}/${entry.name}`;
    if (entry.isDirectory() && (/^journal(\/\d+){1,3}$/.test(key) || /^projects\/[^/]+(\/plans)?$/.test(key))) {
      yield* documents(root, key);
    } else if (entry.isFile() && (isNote(key) || isPlan(key) || isStatus(key) || /^journal\/.+\.md$/.test(key))) yield key;
  }
}

export const terms = (query: string) => [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 40);
export const matchQuery = (query: string) => terms(query).map(word => `"${word}"`).join(" OR ");

// A session-local FTS mirror covers fresh writes, pending embeddings and missing QMD.
// Keep only cards and file revisions in JS. Full bodies never enter the picker.
export class Catalog {
  private db = new (sqlite())(":memory:");
  private cache = new Map<string, { revision: string; id: number; card: Card }>();
  private stores: Stores;
  constructor(stores: Stores) {
    this.stores = stores;
    this.db.exec("CREATE VIRTUAL TABLE docs USING fts5(path,title,body,tokenize='porter unicode61')");
  }
  close() { this.db.close(); }
  refresh() {
    const missing = new Set(this.cache.keys());
    const insert = this.db.prepare("INSERT INTO docs(path,title,body) VALUES(?,?,?)");
    const remove = this.db.prepare("DELETE FROM docs WHERE rowid=?");
    for (const name of stores) {
      this.stores.repo(name);
      for (const key of documents(this.stores.root, name)) {
        const file = join(this.stores.root, key);
        const info = stat(file);
        if (!info?.isFile()) continue;
        const revision = `${info.ino}:${info.size}:${info.ctimeMs}:${info.mtimeMs}`;
        const cached = this.cache.get(key);
        if (cached?.revision !== revision) {
          let text;
          try { text = plainFile(file); } catch { continue; }
          if (text === undefined) continue;
          const doc = card(key, text);
          if (cached) remove.run(cached.id);
          const id = Number(insert.run(key, doc.title, text).lastInsertRowid);
          this.cache.set(key, { revision, id, card: doc });
        }
        missing.delete(key);
      }
    }
    for (const key of missing) {
      remove.run(this.cache.get(key)!.id);
      this.cache.delete(key);
    }
    return new Map([...this.cache].map(([key, entry]) => [key, entry.card]));
  }
  search(query: string) {
    const match = matchQuery(query);
    if (!match) return [];
    return this.db.prepare("SELECT path FROM docs WHERE docs MATCH ? ORDER BY bm25(docs,1.5,4,1) LIMIT 200")
      .all(match).map(row => String(row.path));
  }
}
