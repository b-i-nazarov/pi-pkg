import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readReference, searchBranches } from "../src/modules/agent-memory/branches.ts";
import { Catalog, starter, vocabulary } from "../src/modules/agent-memory/documents.ts";
import { journal } from "../src/modules/agent-memory/projects.ts";
import { Qmd } from "../src/modules/agent-memory/qmd.ts";
import { recall } from "../src/modules/agent-memory/recall.ts";
import { Repository } from "../src/modules/agent-memory/repository.ts";
import { fixture, git, note, shared } from "./repository-fixture.ts";

const signal = new AbortController().signal;
const change = { session: "private-session-value", tool: "write" };
const key = "knowledge/device.md";
const query = { queries: ["*[LITERAL]*"], why: "Find a device note" };
const write = (repo: Repository, name: string, path = key) => repo.change(path, change, () => note(name));
async function sync(repo: Repository) {
  repo.schedule(); await repo.idle();
  assert.equal(repo.warning(), "");
}

test("a guarded change publishes only the selected device path, leaving main, staging and other files alone", async t => {
  const { origin, clone } = fixture(t);
  const root = clone("laptop"), repo = new Repository(root);
  const main = git(origin, "rev-parse", "main");
  writeFileSync(join(root, "unrelated"), "keep staged");
  git(root, "add", "unrelated");
  const staged = git(root, "write-tree");
  await repo.init(); repo.start(); await repo.idle();
  assert.equal(git(origin, "branch", "--list", "machine/*"), "");
  assert.ok(!existsSync(join(root, "knowledge/.git")));
  writeFileSync(repo.path("knowledge/stray.md"), note("Do not publish"));
  await repo.sweep();
  await assert.rejects(write(repo, "Replacement", "knowledge/stray.md"), /Uncommitted/);
  await write(repo, "Local"); await repo.idle();
  assert.equal(repo.warning(), "");
  assert.equal(git(origin, "ls-tree", "-r", "--name-only", "machine/laptop"), key);
  assert.equal(git(origin, "show", `machine/laptop:${key}`), note("Local").trim());
  await write(repo, "Local");
  assert.equal(git(root, "rev-list", "--count", "machine/laptop"), "1");
  const entry = await journal(repo, { ...change, tool: "journal_add" }, { entry: "done", text: "Test write" });
  await repo.idle();
  assert.doesNotMatch(git(origin, "show", `machine/laptop:${entry}`), /private-session-value/);
  assert.doesNotMatch(git(origin, "log", "--format=%B", "machine/laptop"), /private-session-value/);
  assert.equal(git(origin, "rev-parse", "main"), main);
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.equal(git(root, "write-tree"), staged);
  repo.close();
  const restored = new Repository(clone("laptop", "replacement"));
  await restored.init();
  assert.equal(restored.read(key), note("Local"));
  assert.equal(restored.read(entry), repo.read(entry));
  restored.close();
});

test("prioritize main and current device, then all others, with safe reads, filters, limits and revision-aware deduplication", async t => {
  const { clone } = fixture(t);
  const laptop = new Repository(clone("laptop")), desktop = new Repository(clone("desktop")), third = new Repository(clone("third"));
  await Promise.all([laptop.init(), desktop.init(), third.init()]);
  await write(desktop, "Desktop"); await desktop.idle();
  await write(third, "Third"); await third.idle();
  await write(laptop, "Local"); await laptop.idle();
  writeFileSync(join(laptop.root, shared), "unpublished");
  const catalog = new Catalog(laptop), qmd = new Qmd(laptop.root);
  Object.assign(qmd, { index: join(laptop.root, "missing.sqlite"), external: true });
  t.after(() => { catalog.close(); qmd.close(); laptop.close(); desktop.close(); third.close(); });
  const v = vocabulary(starter);
  let prompt = "";
  const ctx = { model: fauxProvider().getModel(), modelRegistry: { streamSimple(_m: unknown, payload: { messages: { content: string }[] }) {
    prompt = payload.messages[0]!.content;
    return { result: async () => fauxAssistantMessage("[1]") };
  } } } as unknown as ExtensionContext;
  const state = { catalog, qmd, seen: new Set<string>(), latest: "", repository: laptop };
  const input = { ...query, tags: ["testing"], kind: "gotcha", limit: 2 };
  const first = await recall(input, ctx, state, v, signal);
  assert.equal(first.keys.length, 2);
  assert.ok(first.text.includes(`origin/main:${shared}`));
  assert.match(first.text, /Local summary/);
  assert.match(prompt, /Local summary/);
  assert.doesNotMatch(prompt + first.text, /Shared summary|Desktop summary|Third summary|origin\/machine|Café/);
  const location = `origin/machine/desktop:${key}`;
  const read = (where: string) => readReference(laptop.git, where, state.seen, signal);
  await assert.rejects(read(location), /Unknown/);
  const pair = await Promise.all([1, 2].map(() => recall(input, ctx, state, v, signal)));
  const results = pair.map(r => r.text).join("\n");
  assert.equal(pair.flatMap(r => r.keys).length, 2);
  assert.ok(results.includes(location) && results.includes(`origin/machine/third:${key}`));
  assert.doesNotMatch(results, /Café|origin\/machine\/laptop|TAGS.md|link.md|large.md|raw.md/);
  assert.match(await read(location), /Desktop summary/);
  await assert.rejects(read("origin/main:.git/config"), /Unknown/);
  await assert.rejects(read("origin/main:shared/knowledge/link.md"), /Unknown/);
  assert.deepEqual([...catalog.refresh().keys()], [key]);
  const find = (filter: Parameters<typeof searchBranches>[1]) => searchBranches(laptop.git, filter, catalog.refresh(), signal);
  assert.deepEqual(await find({ tags: ["git"] }), []);
  assert.deepEqual(await find({ kind: "status" }), []);
  assert.equal((await find({ queries: ["nonsense", "--fetch"], kind: "gotcha" })).length, 3);
  await write(desktop, "Revised"); await desktop.idle();
  assert.match(await read(location), /Desktop summary/);
  await sync(laptop);
  await assert.rejects(read(location), /changed/);
  assert.equal((await recall(input, ctx, state, v, signal)).keys.length, 1);
  assert.match(await read(location), /Revised summary/);
  await assert.rejects(searchBranches(laptop.git, query, new Map(), AbortSignal.abort()), /abort/i);
});

test("offline writes survive restart and only the queued commits are retried, including a lost push acknowledgement", async t => {
  const { origin, clone } = fixture(t);
  const root = clone("portable"), repo = new Repository(root);
  await repo.init(); await write(repo, "First"); await repo.idle();
  renameSync(origin, origin + ".offline");
  await write(repo, "Second"); await write(repo, "Third"); await repo.idle();
  assert.match(repo.warning(), /fetch failed/);
  assert.equal(repo.read(key), note("Third"));
  assert.equal(git(root, "rev-list", "--count", "machine/portable"), "3");
  assert.equal(git(origin + ".offline", "rev-list", "--count", "machine/portable"), "1");
  repo.close(); renameSync(origin + ".offline", origin);
  const resumed = new Repository(root);
  await resumed.init();
  const transfer = resumed.git.transfer.bind(resumed.git);
  resumed.git.transfer = async (commit, signal) => { await transfer(commit, signal); if (commit) throw new Error("lost response"); };
  resumed.start(); await resumed.idle();
  assert.match(resumed.warning(), /push failed/);
  assert.equal(git(origin, "rev-list", "--count", "machine/portable"), "3");
  await sync(resumed);
  assert.equal(git(root, "for-each-ref", "refs/agent-memory"), "");
  resumed.close();
  await assert.rejects(write(resumed, "Closed"), /abort/i);
});

test("two writers on one clone serialize; a different clone using the same label cannot overwrite the published history", async t => {
  const { origin, clone } = fixture(t);
  const root = clone("same"), a = new Repository(root), b = new Repository(root), conflict = new Repository(clone("same", "second"));
  await Promise.all([a.init(), b.init(), conflict.init()]);
  await Promise.all([write(a, "One"), write(b, "Two", "knowledge/two.md")]);
  await Promise.all([a.idle(), b.idle()]);
  const tip = git(origin, "rev-parse", "machine/same");
  assert.equal(git(origin, "rev-list", "--count", tip), "2");
  await write(conflict, "Do not overwrite"); await conflict.idle();
  assert.match(conflict.warning(), /Conflict/);
  assert.equal(git(origin, "rev-parse", "machine/same"), tip);
  assert.equal(conflict.read(key), note("Do not overwrite"));
  await assert.rejects(write(conflict, "No"), /Conflict/);
  a.close(); b.close(); conflict.close();
  const reopened = new Repository(conflict.root);
  await reopened.init();
  assert.match(reopened.warning(), /Conflict/);
  assert.equal(reopened.read(key), note("Do not overwrite"));
  await assert.rejects(write(reopened, "Still blocked"), /Conflict/);
  reopened.close();
});

test("GitHub transfers require a verified private destination and never send an implicit push or tags", async t => {
  const { clone } = fixture(t);
  const root = clone("safe");
  const url = "https://github.com/example/fixture.git";
  git(root, "remote", "set-url", "origin", url);
  git(root, "config", "memory.syncOrigin", url);
  const repo = new Repository(root);
  await repo.init();
  t.after(() => repo.close());
  const respond = (nameWithOwner: string, visibility: string) => {
    repo.git.githubInfo = async name => {
      assert.equal(name, "example/fixture");
      return { nameWithOwner, visibility };
    };
  };
  const commands: string[][] = [];
  const raw = repo.git.raw.bind(repo.git);
  repo.git.raw = async (args, options) => {
    if (!options?.network) return raw(args, options);
    commands.push(args);
    return Buffer.alloc(0);
  };
  const tip = git(root, "rev-parse", "HEAD");
  respond("example/fixture", "PUBLIC");
  await assert.rejects(repo.git.transfer(undefined, signal), /private/);
  respond("example/other", "PRIVATE");
  await assert.rejects(repo.git.transfer(tip, signal), /private/);
  assert.equal(commands.length, 0);
  respond("example/fixture", "PRIVATE");
  await repo.git.transfer(tip, signal);
  assert.deepEqual(commands, [["push", "--no-follow-tags", "--recurse-submodules=no", url, `${tip}:refs/heads/machine/safe`]]);
});

test("refuse an unpinned destination, retargeting, unsafe files, unreviewed commits, credentials and dirty targets", async t => {
  const { origin, clone, dir } = fixture(t);
  const root = clone("safe"), repo = new Repository(root);
  git(root, "config", "memory.syncOrigin", dir);
  await assert.rejects(repo.init(), /origin/);
  git(root, "config", "memory.syncOrigin", origin);
  await repo.init();
  for (const path of [".git/config", "projects/demo/evidence/raw.md", "knowledge/.hidden.md", "shared/knowledge/x.md", "knowledge/x.txt"]) {
    await assert.rejects(write(repo, "No", path), /supported/);
  }
  await assert.rejects(write(repo, "password: not-a-real-secret"), /credential/);
  await assert.rejects(repo.change(key, change, () => "bad"), /kind/);
  assert.equal(repo.read(key), undefined);
  symlinkSync(join(root, shared), repo.path("knowledge/link.md"));
  await assert.rejects(write(repo, "No", "knowledge/link.md"), /symlink/);
  git(root, "remote", "set-url", "--push", "origin", dir);
  await assert.rejects(write(repo, "No"), /origin/);
  git(root, "config", "--unset", "remote.origin.pushurl");
  git(root, "config", "memory.machine", "changed");
  await assert.rejects(new Repository(root).init(), /Device/);
  git(root, "config", "memory.machine", "safe");
  git(root, "update-ref", "refs/heads/machine/safe", "HEAD");
  await assert.rejects(write(repo, "No"), /Conflict/);
  repo.start(); await repo.idle();
  assert.match(repo.warning(), /Conflict/);
  assert.equal(git(origin, "branch", "--list", "machine/*"), "");
  repo.close();
  const other = new Repository(clone("other"));
  mkdirSync(join(other.root, "memory/.git"), { recursive: true });
  await assert.rejects(other.init(), /Unsafe/);
});
