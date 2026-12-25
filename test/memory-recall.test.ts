import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Catalog, starter, vocabulary } from "../src/modules/agent-memory/documents.ts";
import { Qmd } from "../src/modules/agent-memory/qmd.ts";
import { checkRecall, fuse, nearby, recall } from "../src/modules/agent-memory/recall.ts";
import { sqlite, Stores } from "../src/modules/agent-memory/store.ts";
import { matching, Warnings } from "../src/modules/agent-memory/triggers.ts";

const v = vocabulary(starter);
const note = (name: string, kind = "gotcha") => `---\nkind: ${kind}\ntags: [git]\nsummary: ${name} Git commits\n---\n# ${name}\nPrivate body\n## Source\nUser test\n`;
const controller = new AbortController();
const input = { queries: ["commit nonsense"], why: "Understand commits" };
const model = fauxProvider().getModel();
function context(response: string, observe?: (prompt: string) => void) {
  return { model, modelRegistry: { streamSimple(_m: unknown, payload: { messages: { content: string }[] }) {
    observe?.(payload.messages[0]!.content);
    return { result: async () => fauxAssistantMessage(response) };
  } } } as unknown as ExtensionContext;
}
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pkg-recall-"));
  const stores = new Stores(join(dir, "memory-test"));
  await stores.init();
  const catalog = new Catalog(stores);
  const qmd = new Qmd(stores.root);
  Object.assign(qmd, { index: join(dir, "missing.sqlite"), external: true });
  const seen = new Set<string>();
  t.after(() => { qmd.close(); catalog.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(stores.path("knowledge/first.md"), note("First"));
  writeFileSync(stores.path("knowledge/second.md"), note("Second"));
  return { stores, catalog, qmd, seen, latest: "x".repeat(2100) };
}

test("recall requires intent, validates limits, permits a reasoned skip and filters alone", () => {
  for (const bad of [{}, { skip: " " }, { why: "x" }, { queries: ["x"] }, { ...input, limit: 9 }, { ...input, queries: Array(5).fill("a") }]) {
    assert.throws(() => checkRecall(bad));
  }
  checkRecall({ skip: "Greeting" });
  checkRecall({ why: "Convention", kind: "convention" });
  assert.deepEqual(fuse([["a", "b"], ["c", "b"]]), ["b", "a", "c"]);
});

test("BM25 matches any word, picker gets cards only, deduplication survives parallel calls", async t => {
  const state = await setup(t);
  let prompt = "";
  const ctx = context("[2,1]", input => { prompt = input; });
  const calls = await Promise.all([1, 2].map(() => recall(input, ctx, state, v, controller.signal)));
  assert.equal(calls.flatMap(r => r.keys).length, 2);
  assert.equal(state.seen.size, 2);
  assert.equal(JSON.parse(prompt).latest.length, 2000);
  assert.doesNotMatch(prompt, /Private body/);
  assert.match(calls[0]!.text, /QMD index unavailable/);
  assert.match(calls[1]!.text, /already shown/);
  assert.doesNotMatch(calls[0]!.text, /Private body/);
  assert.ok(calls[0]!.usage);
  assert.match(nearby(state.catalog, "knowledge/first.md"), /second.md/);
});

test("picker can select none; malformed output preserves usage and falls back to bounded results", async t => {
  const state = await setup(t);
  const filtered = { tags: ["git"], why: "List rules", kind: "gotcha", limit: 1 };
  assert.deepEqual((await recall(filtered, context("[]"), state, v, controller.signal)).keys, []);
  assert.equal(state.seen.size, 0);
  const fallback = await recall(filtered, context("[999]"), state, v, controller.signal);
  assert.match(fallback.text, /Not picked by the model/);
  assert.ok(fallback.usage);
  assert.equal(fallback.keys.length, 1);
  await assert.rejects(recall({ ...filtered, tags: ["fabricated"] }, context("[]"), state, v, controller.signal), /Unknown tag/);
  await assert.rejects(recall(input, context("[]"), state, v, AbortSignal.abort()), /abort/i);
});

test("read-only QMD index: exact collection, stale and deleted files, partial vector failure and live fallback", async t => {
  const state = await setup(t);
  const { stores, catalog, qmd } = state;
  const db = new (sqlite())(qmd.index);
  db.exec(`CREATE TABLE documents(id INTEGER PRIMARY KEY, collection, path, hash, active);
    CREATE TABLE store_collections(name,path); CREATE VIRTUAL TABLE documents_fts USING fts5(filepath,title,body);`);
  db.prepare("INSERT INTO store_collections VALUES (?,?)").run(qmd.collection, stores.root);
  for (const [key, card] of catalog.refresh()) {
    const row = db.prepare("INSERT INTO documents(collection,path,hash,active) VALUES(?,?,?,1)").run(qmd.collection, key, card.digest);
    db.prepare("INSERT INTO documents_fts(rowid,filepath,title,body) VALUES (?,?,?,?)").run(row.lastInsertRowid, key, card.title, stores.read(key)!);
  }
  db.close();
  const queries = ["nonsense First", "nohit"];
  assert.deepEqual(qmd.keyword(queries, catalog.refresh())?.lists, [["knowledge/first.md"], []]);
  qmd.vector = async query => {
    if (query === "nohit") throw new Error("Timed out");
    return ["knowledge/second.md", "knowledge/gone.md"];
  };
  const r = await recall({ ...input, queries }, context("[2]"), state, v, controller.signal);
  assert.deepEqual(r.keys, ["knowledge/second.md"]);
  assert.match(r.text, /Vector search unavailable/);
  rmSync(stores.path("knowledge/second.md"));
  writeFileSync(stores.path("knowledge/first.md"), note("Fresh"));
  const stale = await recall({ ...input, queries: ["Fresh"] }, context("[1]"), state, v, controller.signal);
  assert.match(stale.text, /behind by 1/);
  assert.deepEqual(stale.keys, ["knowledge/first.md"]);
});

test("background index coalesces commits, keeps pending marker on failure and retries on startup", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pkg-qmd-"));
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ["XDG_CACHE_HOME", "INDEX_PATH", "AGENT_MEMORY_QMD_BIN"]) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.XDG_CACHE_HOME = dir;
  delete process.env.INDEX_PATH;
  process.env.AGENT_MEMORY_QMD_BIN = join(dir, "absent-qmd");
  const a = new Qmd(join(dir, "fixture"));
  a.schedule(); await a.idle();
  assert.match(a.warning(), /ENOENT/);
  assert.match(a.status(), /pending since/);
  a.close();
  writeFileSync(process.env.AGENT_MEMORY_QMD_BIN, `#!/bin/sh\nprintf '%s\\n' "$3" >> log\ntouch "$INDEX_PATH"\n`, { mode: 0o700 });
  const b = new Qmd(join(dir, "fixture"));
  b.start(); b.schedule(); b.schedule(); await b.idle();
  assert.equal(b.warning(), "");
  assert.match(b.status(), /Index: present/);
  const log = readFileSync(join(b.folder, "log"), "utf8");
  assert.match(log, /^(update\nembed\n){1,2}$/);
  assert.equal(existsSync(join(b.folder, "reindex.pending")), false);
  b.close();
});

test("vocabulary matches path/tool/command triggers and cancelled checks do not consume cards", async t => {
  const { catalog, seen, stores } = await setup(t);
  const rules = vocabulary(starter + "| `extra` | Probe | `path: ~/example/`<br>`tool: example_tool` |\n");
  assert.deepEqual(matching(rules, "bash", { command: "git rebase main" }).tags, ["git"]);
  assert.deepEqual(matching(rules, "codemode", { script: "tools.bash({command:'git push'})" }).tags, ["git"]);
  assert.deepEqual(matching(rules, "read", { path: "~/example/test.md" }).tags, ["extra"]);
  assert.deepEqual(matching(rules, "example_tool", {}).tags, ["extra"]);
  mkdirSync(stores.path("projects/demo/evidence"), { recursive: true });
  writeFileSync(stores.path("projects/demo/evidence/raw.md"), note("Evidence"));
  writeFileSync(stores.path("knowledge/not-warning.md"), note("Other", "decision"));
  assert.equal(catalog.refresh().size, 3);
  const fail = (error: unknown) => assert.fail(String(error));
  let cancelled = false;
  const slow = new Warnings(["git"], "git commit", catalog, seen, async (_text, _card, signal) => {
    signal.addEventListener("abort", () => { cancelled = true; });
    await delay(100, undefined, { signal }); return 1;
  }, fail);
  assert.deepEqual(await slow.deliver(seen, 5), []);
  assert.equal(cancelled, true);
  assert.equal(seen.size, 0);
  const fast = new Warnings(["git"], "git commit", catalog, seen, async (_text, card) => card.title === "First" ? 0.3 : 0.29, fail);
  assert.deepEqual((await fast.deliver(seen)).map(c => c.title), ["First"]);
  const local = new Warnings(["git"], "git commit", catalog, seen, undefined, fail);
  assert.deepEqual((await local.deliver(seen)).map(c => c.title), ["Second"]);
});
