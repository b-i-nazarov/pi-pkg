import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Catalog, starter, vocabulary } from "../src/modules/agent-memory/documents.ts";
import { Mirror } from "../src/modules/agent-memory/mirror.ts";
import { Qmd } from "../src/modules/agent-memory/qmd.ts";
import { recall } from "../src/modules/agent-memory/recall.ts";
import { gitEnv, maxBytes, Stores } from "../src/modules/agent-memory/store.ts";

const signal = new AbortController().signal;
const note = "---\nkind: gotcha\ntags: [pi, testing]\nsummary: Private summary\n---\n# Private title\nCafé *[literal]* --fetch\n## Source\nSynthetic\n";
const shared = "shared/knowledge/example.md";
const project = "projects/demo/status.md";
const query = { queries: ["*[LITERAL]*"], why: "Find a remote note" };

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pkg-mirror-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "live"), repo = join(dir, "mirror");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
    "-c", "user.email=fixture@localhost", ...args], { cwd: repo, encoding: "utf8", env: gitEnv() });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  git("init", "-q", "-b", "main");
  const publish = (ref: string) => {
    git("add", "--", "shared", "knowledge", "projects", "journal", "memory");
    git("commit", "-qm", "fixture");
    git("update-ref", `refs/remotes/origin/${ref}`, "HEAD");
  };
  put(shared, note);
  put("shared/knowledge/TAGS.md", note);
  put("shared/projects/demo/status.md", note);
  put("shared/knowledge/large.md", note + "x".repeat(maxBytes));
  put("shared/knowledge/raw.md", note + "\0");
  symlinkSync("example.md", join(repo, "shared/knowledge/link.md"));
  put("knowledge/device.md", note.replace("[pi, testing]", "[git]") + "tags: [pi]\n");
  put("knowledge/.hidden.md", note);
  put("memory/fact.md", note.replace("gotcha", "fact"));
  put(project, "---\nkind: status\ntitle: Remote project\n---\n*[literal]*\n");
  put("projects/demo/plans/one.md", "---\nkind: plan\n---\n*[literal]*\n");
  put("projects/demo/evidence/raw.md", note);
  put("journal/2026/01/02/event.md", "*[literal]*\n");
  publish("main");
  git("update-ref", "refs/remotes/origin/machine/desktop", "HEAD");
  git("update-ref", "refs/remotes/origin/machine/not/allowed", "HEAD");
  git("update-ref", "refs/remotes/origin/other", "HEAD");
  return { root, repo, git, put, publish, mirror: new Mirror(root, repo) };
}

test("only last fetched supported blobs match; literal OR, real frontmatter filters, no worktree/index changes", async t => {
  const { mirror, git, put } = fixture(t);
  put(shared, "not fetched");
  git("add", "--", shared);
  put("shared/knowledge/new.md", note);
  const before = git("status", "-sb");
  const find = async (input: Parameters<Mirror["search"]>[0]) => (await mirror.search(input, signal))?.map(hit => hit.location);
  assert.deepEqual(await find(query), [`origin/main:${shared}`, "origin/machine/desktop:journal/2026/01/02/event.md",
    "origin/machine/desktop:knowledge/device.md", "origin/machine/desktop:memory/fact.md",
    "origin/machine/desktop:projects/demo/plans/one.md", `origin/machine/desktop:${project}`]);
  assert.deepEqual(await find({ queries: ["no hit", "--fetch"], kind: "gotcha", tags: ["build", "pi"] }), [`origin/main:${shared}`]);
  assert.deepEqual(await find({ kind: "journal" }), ["origin/machine/desktop:journal/2026/01/02/event.md"]);
  assert.deepEqual(await find({ queries: [".*", "not fetched", "example.md"] }), []);
  assert.deepEqual(await find({ kind: "fact", tags: ["git"] }), []);
  assert.equal(git("status", "-sb"), before);
});

test("native recall shares its limit and delivery history without exposing mirror bodies to the picker or QMD", async t => {
  const { root, repo, mirror, put, publish } = fixture(t);
  const stores = new Stores(root);
  await stores.init();
  writeFileSync(stores.path("knowledge/local.md"), note.replaceAll("Private", "Local"));
  const catalog = new Catalog(stores), qmd = new Qmd(root);
  Object.assign(qmd, { index: join(root, "missing.sqlite"), external: true });
  t.after(() => { catalog.close(); qmd.close(); });
  const v = vocabulary(starter);
  let prompt = "";
  const ctx = { model: fauxProvider().getModel(), modelRegistry: { streamSimple(_m: unknown, payload: { messages: { content: string }[] }) {
    prompt = payload.messages[0]!.content;
    return { result: async () => fauxAssistantMessage("[1]") };
  } } } as unknown as ExtensionContext;
  const state = { catalog, qmd, seen: new Set<string>(), latest: "", mirror };
  const input = { ...query, tags: ["testing"], kind: "gotcha", limit: 1 };
  const first = await recall(input, ctx, state, v, signal);
  assert.deepEqual(first.keys, ["knowledge/local.md"]);
  assert.doesNotMatch(first.text, /origin\//);
  assert.match(prompt, /Local summary/);
  assert.doesNotMatch(prompt, /Private|origin\/|example.md/);
  const pair = await Promise.all([1, 2].map(() => recall(input, ctx, state, v, signal)));
  assert.equal(pair.flatMap(r => r.keys).length, 1);
  const result = pair.find(r => r.keys.length)!;
  assert.ok(result.text.includes(`origin/main:${shared}`));
  assert.doesNotMatch(result.text, /Private|Café|No new relevant cards/);
  assert.deepEqual([...catalog.refresh().keys()], ["knowledge/local.md"]);
  const resumed = { ...state, seen: new Set([...first.keys, ...result.keys]), mirror: new Mirror(root, repo) };
  assert.deepEqual((await recall(input, ctx, resumed, v, signal)).keys, []);
  put(shared, note + "new revision\n"); publish("main");
  assert.ok((await recall(input, ctx, resumed, v, signal)).text.includes(`origin/main:${shared}`));
});

test("invalid or overlapping mirrors fail closed; cancellation is not swallowed", async t => {
  const { root, repo, mirror, git } = fixture(t);
  const link = join(dirname(repo), "alias");
  symlinkSync(repo, link);
  for (const invalid of [new Mirror(repo, repo), new Mirror(dirname(repo), repo), new Mirror(join(repo, "live"), repo),
    new Mirror(root, link), new Mirror(root, "relative")]) {
    assert.equal(await invalid.search(query, signal), undefined);
    assert.match(invalid.status(), /unavailable/);
  }
  await assert.rejects(mirror.search(query, AbortSignal.abort()), /abort/i);
  git("update-ref", "-d", "refs/remotes/origin/main");
  assert.equal(await mirror.search(query, signal), undefined);
});
