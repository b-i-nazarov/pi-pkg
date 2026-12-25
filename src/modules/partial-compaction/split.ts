export type Item = Record<string, unknown>;

function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (part?.type === "input_image") chars += 4800; // Pi's fixed image allowance, not the data URL.
    else if (typeof part?.text === "string") chars += part.text.length;
  }
  return chars;
}

export function estimateItems(items: Item[]): number {
  let tokens = 0;
  for (const item of items) {
    let chars = contentChars(item.content) + contentChars(item.summary) + contentChars(item.output);
    chars += contentChars(item.name) + contentChars(item.input) + contentChars(item.arguments);
    if (item.type === "tool_search_call") chars += contentChars((item.arguments as Item)?.query);
    if (Array.isArray(item.tools)) chars += JSON.stringify(item.tools).length;
    tokens += Math.ceil(chars / 4);
  }
  return tokens;
}

const outputTypes = new Map([
  ["function_call", "function_call_output"],
  ["custom_tool_call", "custom_tool_call_output"],
  ["tool_search_call", "tool_search_output"],
]);

type Group = { items: Item[]; response: boolean };

// Pi emits one response as reasoning, assistant text and calls in any order,
// then all the results. The last result closes the batch even without a new user.
function groupResponses(input: Item[]) {
  const groups: Group[] = [];
  const latest = new Map<string, Group>();
  const seen = new Set<string>();
  const pending = new Map<string, string>();
  let batch: Group | undefined;

  for (const [i, item] of input.entries()) {
    const { type, role, call_id: id, name, namespace } = item;
    if (item.status !== undefined && item.status !== "completed") return;
    const message = type === undefined || type === "message";
    const outputType = typeof type === "string" ? outputTypes.get(type) : undefined;
    const response = outputType !== undefined || type === "reasoning" || (message && role === "assistant");
    if (!response && input[i - 1]?.type === "reasoning") return;
    if (response) {
      if (!batch) {
        batch = { items: [], response: true };
        groups.push(batch);
      }
      batch.items.push(item);
      if (outputType) {
        if (typeof id !== "string" || !id || seen.has(id)) return;
        if (type !== "tool_search_call" && (typeof name !== "string" || !name)) return;
        if (namespace !== undefined && typeof namespace !== "string") return;
        seen.add(id);
        pending.set(id, outputType);
        latest.set(JSON.stringify([type, namespace, name]), batch);
      }
    } else if (pending.size) {
      if (!batch || typeof id !== "string" || typeof type !== "string" || pending.get(id) !== type) return;
      batch.items.push(item);
      pending.delete(id);
      if (!pending.size) batch = undefined;
    } else {
      const instruction = message && (role === "user" || role === "developer" || role === "system");
      if (!instruction && type !== "additional_tools" && type !== "configuration_update") return;
      batch = undefined;
      groups.push({ items: [item], response: false });
    }
  }
  if (pending.size || input.at(-1)?.type === "reasoning") return;
  return { groups, latest };
}

export function splitPrefix(
  input: Item[],
  keepRecentTokens: number,
  keepLastToolCall: boolean,
): { cut: number; prefix: Item[]; pinned: Item[] } | undefined {
  if (!Number.isSafeInteger(keepRecentTokens) || keepRecentTokens <= 0) return;
  const history = groupResponses(input);
  if (!history) return;
  const { groups, latest } = history;

  // Keep whole responses, including the prompt/setup immediately before the
  // first retained response. A trailing effort update isn't itself a turn.
  let remaining = keepRecentTokens;
  while (groups.length) {
    const group = groups.pop()!;
    remaining -= estimateItems(group.items);
    if (remaining <= 0 && (group.response || group.items[0]!.role === "user")) break;
  }
  while (groups.length && !groups.at(-1)!.response) groups.pop();

  const protectedGroups = new Set(latest.values());
  const prefix: Item[] = [];
  const pinned: Item[] = [];
  let useful = false;
  for (const group of groups) {
    const pin = keepLastToolCall && protectedGroups.has(group);
    if (group.response && !pin) useful = true;
    const target = pin ? pinned : prefix;
    for (const item of group.items) target.push(item);
  }
  if (!useful) return;
  return { cut: prefix.length + pinned.length, prefix, pinned };
}
