import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createEditToolDefinition, type ExtensionAPI, type ExtensionToolContext, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { Catalog, starter, validate, vocabulary, vocabularyKey } from "../src/modules/agent-memory/documents.ts";
import { installGuards, Versions } from "../src/modules/agent-memory/guards.ts";
import { locked, run, Stores, stores } from "../src/modules/agent-memory/store.ts";

const session = "test-session";
const change = { session, tool: "write" };
const note = "---\nkind: gotcha\ntags: [git]\nsummary: Verify the branch.\n---\n# Branch\nHello\n## Source\nA test.\n";
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pkg-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = new Stores(join(dir, "agent-memory"));
  await s.init();
  return s;
}
function git(repo: string, ...args: string[]) { return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }); }

test("four separate local repos, path-only commits, outside changes and no-ops", async t => {
  const s = await setup(t);
  for (const name of stores) assert.equal(git(s.repo(name), "remote"), "");
  const repo = s.repo("knowledge");
  writeFileSync(join(repo, "staged.md"), "untouched");
  git(repo, "add", "staged.md");
  await s.change("knowledge/a.md", change, () => note);
  await s.change("knowledge/a.md", change, () => note);
  assert.equal(git(repo, "rev-list", "--count", "HEAD").trim(), "1");
  assert.equal(git(repo, "ls-tree", "--name-only", "HEAD").trim(), "a.md");
  assert.match(git(repo, "log", "-1", "--format=%B"), /Session: test-session\nTool: write/);
  writeFileSync(join(repo, "a.md"), "manual");
  await s.change("knowledge/a.md", change, old => old + " edit");
  assert.match(git(repo, "log", "-2", "--format=%B"), /Swept-By: test-session/);
  assert.equal(git(repo, "show", "HEAD~1:a.md"), "manual");
  rmSync(join(repo, "a.md"));
  writeFileSync(join(repo, "b.md"), note);
  await s.sweep("other");
  assert.equal(git(repo, "diff", "--cached", "--name-only").trim(), "staged.md");
  assert.equal(git(repo, "ls-tree", "--name-only", "HEAD").trim(), "b.md");
  assert.equal(git(repo, "rev-list", "--count", "HEAD").trim(), "5");
  assert.match(git(repo, "log", "-1", "--format=%B"), /Swept-By: other/);
});

test("a process killed holding an exclusive lock cannot strand it", { timeout: 8000 }, async t => {
  const s = await setup(t);
  const file = join(s.repo("memory"), ".git/agent-memory.lock");
  const child = spawn(process.execPath, ["-e", `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); console.log('locked'); setInterval(()=>{},1000)`, file]);
  t.after(() => { child.kill("SIGKILL"); });
  await once(child.stdout, "data");
  await assert.rejects(locked(file, async () => {}, undefined, 25), /locked/);
  const done = once(child, "exit");
  child.kill("SIGKILL");
  await done;
  assert.equal(await locked(file, async () => 7, undefined, 100), 7);
});

test("concurrent Pi processes preserve independent edits to a single path", { timeout: 20_000 }, async t => {
  const s = await setup(t);
  const module = new URL("../src/modules/agent-memory/store.ts", import.meta.url).href;
  const ids = Array.from({ length: 6 }, (_, i) => `worker-${i}`);
  await Promise.all(ids.map(session => run(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { Stores } from ${JSON.stringify(module)};
    const s = new Stores(process.argv[1]); const session = process.argv[2];
    await s.change('memory/shared.md', { session, tool:'edit' }, old => (old ?? '') + session + '\\n');`, s.root, session], { timeout: 12_000 })));
  assert.deepEqual(s.read("memory/shared.md")!.trim().split("\n").sort(), ids);
  assert.equal(git(s.repo("memory"), "rev-list", "--count", "HEAD").trim(), String(ids.length));
  assert.equal(git(s.repo("memory"), "status", "--porcelain"), "");
});

test("rejects escapes, symlinks in either direction, hidden paths and oversize content", async t => {
  const s = await setup(t);
  const outside = join(s.root, "..", "alias");
  symlinkSync(join(s.repo("memory"), ".git"), outside);
  symlinkSync(join(s.repo("memory"), ".git"), join(s.root, "knowledge", "bad"));
  symlinkSync(join(s.root, ".."), join(s.root, "knowledge", "escape"));
  assert.throws(() => s.locate(`${outside}/config`, "/"), /symlink/);
  assert.throws(() => s.locate(`file://${outside}/hooks/missing`, "/"), /symlink/);
  for (const key of ["memory/.git/config", "memory/../knowledge/out.md", "knowledge/bad/hooks/pre-commit", "knowledge/escape/other.md", "../other.md"]) {
    await assert.rejects(s.change(key, change, () => "bad"));
  }
  assert.equal(s.locate("unrelated.md", "/"), undefined);
  await assert.rejects(s.change("memory/big.md", change, () => "é".repeat(600_000)), /1 MiB/);
  assert.equal(s.read("memory/big.md"), undefined);
  assert.equal(existsSync(join(s.repo("memory"), ".git/hooks/pre-commit")), false);
});

test("outside writes are stock Pi; memory overwrites require a complete stable read and validate edits before writing", async t => {
  const s = await setup(t);
  await s.change(vocabularyKey, change, () => starter);
  const key = "knowledge/branch.md";
  const path = s.path(key);
  await s.change(key, change, () => note);
  const versions = new Versions(s);
  const catalog = new Catalog(s);
  t.after(() => catalog.close());
  const definitions = new Map<string, ReturnType<typeof createEditToolDefinition>>();
  const pi = { getAllTools: () => [{ name: "write" }, { name: "edit" }],
    registerTool(tool: ReturnType<typeof createEditToolDefinition>) { definitions.set(tool.name, tool); } } as unknown as ExtensionAPI;
  const ctx = { cwd: s.root } as ExtensionToolContext;
  const cleanup = installGuards(pi, { session, stores: s, versions, catalog, signal: new AbortController().signal, ready: Promise.resolve() }, s.root);
  const exec = (name: string, input: object) => definitions.get(name)!.execute("id", input as never, undefined, undefined, ctx);
  const rewrite = () => exec("write", { path, content: note + "[h:123]" });
  const finishRead = (text: string) => versions.after({ toolCallId: "read1", content: [{ type: "text", text }] } as ToolResultEvent);
  await assert.rejects(rewrite(), /Stale/);
  versions.before("read1", key); finishRead(note.slice(0, 15));
  await assert.rejects(rewrite(), /Stale/);
  versions.before("read1", key);
  await s.change(key, change, () => note + "outside");
  finishRead(note);
  await assert.rejects(rewrite(), /Stale/);
  versions.before("read1", key); finishRead(s.read(key)!);
  await rewrite();
  assert.equal(s.read(key), note);
  await s.change(key, change, () => note + "other");
  assert.equal(versions.changes().length, 1);
  assert.deepEqual(versions.changes(), []);
  await assert.rejects(rewrite(), /Stale/);
  await assert.rejects(exec("edit", { path, edits: [{ oldText: "gotcha", newText: "unknown" }] }), /kind/);
  assert.equal(s.read(key), note + "other");
  await exec("edit", { path, edits: [{ oldText: "Hello", newText: "Updated" }] });
  assert.equal(s.read(key), note.replace("Hello", "Updated") + "other");
  const normal = join(s.root, "..", "normal", "test.md");
  await exec("write", { path: normal, content: "not a note" });
  await exec("edit", { path: normal, edits: [{ oldText: "not a", newText: "still not a" }] });
  assert.equal(readFileSync(normal, "utf8"), "still not a note");
  cleanup();
  assert.equal(definitions.get("edit")!.description, createEditToolDefinition(s.root).description);
});

test("invalid store setup never initializes a nonempty folder as a repo", async t => {
  const s = await setup(t);
  const other = new Stores(join(s.root, "..", "existing"));
  mkdirSync(join(other.root, "knowledge"), { recursive: true });
  writeFileSync(join(other.root, "knowledge", "personal.md"), note);
  await assert.rejects(other.init(), /Not an empty/);
  assert.deepEqual(readdirSync(join(other.root, "knowledge")), ["personal.md"]);
});

test("vocabulary, required fields, provenance, fact and status validation", () => {
  const v = vocabulary(starter);
  const check = (s: string) => validate("knowledge/a.md", s, v);
  check(note);
  for (const bad of ["unknown", "git, git", "git, testing, pi, build, deployment", ""]) {
    assert.throws(() => check(note.replace("[git]", `[${bad}]`)), /known tags/);
  }
  assert.throws(() => check(note.replace("## Source", "## From")), /Source/);
  assert.throws(() => check(note.replace("summary:", "other:")), /summary/);
  assert.throws(() => validate("memory/a.md", note, v), /fact/);
  validate("memory/a.md", note.replace("gotcha", "fact"), v);
  assert.throws(() => validate("projects/work/status.md", note, v), /priority/);
  assert.throws(() => validate("journal/x.md", note, v), /journal_add/);
  assert.throws(() => vocabulary(starter.replace("\\bgit", "[")), /regular expression/);
});
