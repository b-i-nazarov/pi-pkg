import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateItems, splitPrefix, type Item } from "../src/modules/partial-compaction/split.ts";

const user = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const assistant = (text: string) => ({
  type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }],
});
const call = (id: string, name = "read", namespace?: string) => ({
  type: "function_call", call_id: id, name, namespace, arguments: "{}", status: "completed",
});
const result = (id: string) => ({ type: "function_call_output", call_id: id, output: "done" });
const old = [user("first"), assistant("answer")];
const recent = user("next");
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
const effort = { type: "configuration_update", reasoning: { effort: "high" } };

test("keeps a whole recent response with its prompt and trailing Pi configuration", () => {
  const prefix = [{ role: "developer", content: "rules" }, { type: "additional_tools", tools: [] }, ...old];
  const tail = [recent, effort, reasoning, assistant("long answer"), effort];
  const input = [...prefix, ...tail];
  const split = splitPrefix(input, 1, true);
  assert.deepEqual(split, { prefix, pinned: [], cut: prefix.length });
  assert.deepEqual(input.slice(split.cut), tail);
  assert.equal(split.prefix[0], prefix[0]);
});

test("can cut between successive tool batches within a single human turn", () => {
  const prefix = [user("start"), call("a"), result("a")];
  const tail = [reasoning, call("b"), result("b"), assistant("end"), recent];
  const input = [...prefix, ...tail];
  // The budget lands in b's output; b also supersedes a for pinning.
  assert.deepEqual(splitPrefix(input, 3, true), { cut: prefix.length, prefix, pinned: [] });
  assert.equal(splitPrefix(input, estimateItems(input), true), undefined);
});

test("keeps parallel calls, interleaved commentary, reasoning and reversed results indivisible", () => {
  const batch = [
    reasoning, call("a"), { ...assistant("checking"), phase: "commentary" },
    { type: "custom_tool_call", call_id: "b", name: "edit", input: "patch" },
    { type: "custom_tool_call_output", call_id: "b", output: "ok" }, result("a"),
  ];
  const prefix = [...old, recent];
  const tail = [call("c"), result("c"), user("again")];
  const input = [...prefix, ...batch, ...tail];
  assert.deepEqual(splitPrefix(input, estimateItems(tail) + 1, false), { cut: old.length, prefix: old, pinned: [] });
  // The later read supersedes a, but edit still protects the entire earlier batch.
  const split = splitPrefix(input, estimateItems(tail), true);
  assert.deepEqual(split, { cut: prefix.length + batch.length, prefix, pinned: batch });
  assert.equal(split.pinned[0], reasoning);
  assert.deepEqual(splitPrefix(input, 1, false), { cut: input.length - 1, prefix: input.slice(0, -1), pinned: [] });
});

test("pins only the latest complete group per kind, namespace and name in original order", () => {
  const first = [call("a", "run", "one"), result("a")];
  const other = [reasoning, call("b", "run", "two"), result("b")];
  const custom = [
    { type: "custom_tool_call", name: "run", namespace: "one", call_id: "c", input: "test" },
    { type: "custom_tool_call_output", call_id: "c", output: "ok" },
  ];
  const last = [call("d", "run", "one"), call("e", "write"), result("d"), result("e")];
  const search = [
    { type: "tool_search_call", call_id: "f", execution: "client", arguments: { query: "load" } },
    { type: "tool_search_output", call_id: "f", execution: "client", tools: [{ name: "load" }] },
  ];
  const pinned = [...other, ...custom, ...last, ...search];
  const prefix = [user("start"), ...first];
  const input = [...prefix, ...pinned, recent];
  assert.deepEqual(splitPrefix(input, 1, true), { cut: input.length - 1, prefix, pinned });
});

test("a previously pinned batch becomes compactable after a later use of that tool", () => {
  const prior = [reasoning, call("a"), result("a")];
  const newer = [call("b"), result("b")];
  const input = [...prior, ...newer, recent];
  assert.deepEqual(splitPrefix(input, 1, true), { cut: input.length - 1, prefix: prior, pinned: newer });
});

test("skips unsafe histories and cuts with no unprotected response", () => {
  const unsafe: Item[][] = [
    [call("a")], [result("a")], [call("a"), result("b")], [call("a"), call("b"), result("a")],
    [call("a"), { ...result("a"), type: "custom_tool_call_output" }],
    [call("a"), result("a"), call("a"), result("a")], [call("a"), result("a"), result("a")],
    [call("a"), user("interrupted"), result("a")], [reasoning], [{ type: "compaction" }],
    [{ ...call("a"), status: "incomplete" }, result("a")], [call("a"), reasoning, result("a")],
  ];
  for (const items of unsafe) assert.equal(splitPrefix([...old, ...items, recent], 1, false), undefined);
  assert.equal(splitPrefix([], 1, true), undefined);
  assert.equal(splitPrefix([user("first"), call("a"), result("a"), recent], 1, true), undefined);
  assert.equal(splitPrefix([...old, recent], 1000, true), undefined);
});

test("estimates content, not item IDs, ciphertext or image encoding size", () => {
  const huge = "x".repeat(100_000);
  const image = (data: string) => ({ type: "input_image", image_url: `data:image/png;base64,${data}` });
  const items = (data: string) => [
    { ...reasoning, id: data, encrypted_content: data, summary: [{ type: "summary_text", text: "plan" }] },
    { ...result("a"), output: [{ type: "input_text", text: "test" }, image(data)] },
  ];
  assert.equal(estimateItems(items(huge)), estimateItems(items("tiny")));
  assert.equal(estimateItems(items(huge)), 1202);
  const [thought, output] = items(huge);
  const input = [...old, recent, call("b"), result("b"), thought!, call("a"), output!];
  assert.equal(splitPrefix(input, 1300, false), undefined);
});
