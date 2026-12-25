import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Catalog } from "../src/modules/agent-memory/documents.ts";
import { createPlan, findPlan, journal, owner, snapshot, updateStep, view } from "../src/modules/agent-memory/projects.ts";
import { Stores } from "../src/modules/agent-memory/store.ts";

const me = { session: "01a12345-2222-7000-8900-12345678aaaa", tool: "plan_step" };
const other = { ...me, session: "01a12345-2222-7000-8900-12345678bbbb" };
const status = "---\nkind: status\ntitle: Demo\npriority: P1\nstate: active\n---\n## Open\n- Build\n- Test\n";
const input = { project: "demo", title: "Start here", summary: "First plan", steps: ["Build", "Test"], watch: ["projects/demo/status.md"] };
const date = new Date("2026-11-03T00:00:30Z");
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pkg-plans-"));
  const stores = new Stores(join(dir, "bank"));
  await stores.init();
  const catalog = new Catalog(stores);
  t.after(() => { catalog.close(); rmSync(dir, { recursive: true, force: true }); });
  await stores.change("projects/demo/status.md", me, () => status);
  return { stores, catalog };
}

test("different UUIDv7 sessions cannot take each other's steps, even under concurrent claims", async t => {
  const { stores } = await setup(t);
  assert.notEqual(owner(me.session), owner(other.session));
  const key = await createPlan(stores, me, input, date);
  await assert.rejects(createPlan(stores, me, input, date), /already exists/);
  const results = await Promise.allSettled([me, other].map(c => updateStep(stores, c, key, { step: 1, action: "claim" })));
  assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  const [winner, loser] = results[0]!.status === "fulfilled" ? [me, other] : [other, me];
  for (const action of ["claim", "release", "start", "block"] as const) {
    await assert.rejects(updateStep(stores, loser, key, { step: 1, action, reason: "test" }), /owned/);
  }
  await updateStep(stores, winner, key, { step: 1, action: "block", reason: "awaiting review" });
  assert.match(stores.read(key)!, /\[!\] Build — blocked: awaiting review/);
  await updateStep(stores, winner, key, { step: 1, action: "release" });
  assert.match(stores.read(key)!, /\[ \] Build\n/);
  await updateStep(stores, winner, key, { step: 1, action: "start" });
  await updateStep(stores, loser, key, { step: 1, action: "done" });
  assert.match(stores.read(key)!, /\[x\] Build/);
  await updateStep(stores, loser, key, { step: 2, action: "done" });
  assert.equal((await snapshot(stores, key, winner.session)).split("\n").length, 1);
  assert.match(stores.read(key)!, /status: done/);
});

test("snapshot tracks watched revisions, owners and other sessions' changes, respects size and step bounds", async t => {
  const { stores } = await setup(t);
  const key = await createPlan(stores, me, { ...input, steps: Array.from({ length: 20 }, (_, i) => `Build ${i}`) }, date);
  const first = await snapshot(stores, key, me.session);
  assert.equal(first, await snapshot(stores, key, me.session));
  assert.equal(first.match(/Build /g)?.length, 12);
  await stores.change("projects/demo/status.md", other, () => status + "- Release\n");
  assert.notEqual(await snapshot(stores, key, me.session), first);
  await updateStep(stores, other, key, { step: 2, action: "start" });
  const changed = await snapshot(stores, key, me.session);
  assert.match(changed, /Other change:/);
  assert.ok(changed.includes(owner(other.session)));
  assert.match(await snapshot(stores, key, other.session), /\(you\)/);
  await stores.change(key, me, old => old!.replace("Build 0", "x".repeat(6000)));
  assert.ok((await snapshot(stores, key, me.session)).length <= 4800);
});

test("generated project board, plan selection by path/name and UTC journal views", async t => {
  const { stores, catalog } = await setup(t);
  await assert.rejects(createPlan(stores, me, { ...input, project: "../outside" }), /slug/);
  await assert.rejects(createPlan(stores, me, { ...input, project: "missing" }), /status.md/);
  const key = await createPlan(stores, me, input, date);
  const cards = catalog.refresh();
  for (const id of [key, "2026-11-03-start-here.md", "2026-11-03-start-here", stores.path(key)]) assert.equal(findPlan(cards, id, stores), key);
  assert.match(view(cards, { view: "plans", project: "demo", status: "active" }), /Start here/);
  assert.match(view(cards, { view: "plans", status: "done" }), /No matching/);
  await stores.change("projects/urgent/status.md", me, () => status.replace("P1", "P0"));
  await createPlan(stores, me, { ...input, project: "urgent" }, date);
  assert.throws(() => findPlan(catalog.refresh(), "2026-11-03-start-here", stores), /Ambiguous/);
  const board = view(catalog.refresh(), { view: "board" });
  assert.match(board, /^P0 urgent .*Build\nP1 demo /);
  assert.doesNotMatch(board, /Test/);
  for (const entry of ["done", "decision"] as const) {
    const words = entry === "done" ? 25 : 22;
    await assert.rejects(journal(stores, me, { entry, text: "a ".repeat(words + 1) }, date), /at most/);
    await journal(stores, me, { entry, text: "a ".repeat(words), project: "demo" }, date);
  }
  const key1 = await journal(stores, me, { entry: "note", text: "First event" }, date);
  const key2 = await journal(stores, me, { entry: "note", text: "Second event" }, date);
  assert.notEqual(key1, key2);
  assert.match(key1, /^journal\/2026\/11\/03\/000030-/);
  assert.match(stores.read(key1)!, /time: 2026-11-03T00:00:30.000Z/);
  assert.equal(view(catalog.refresh(), { view: "today", date: "2026-11-03", project: "demo" }).split("\n").length, 2);
  assert.match(view(catalog.refresh(), { view: "today", date: "2026-11-04" }), /No matching/);
});
