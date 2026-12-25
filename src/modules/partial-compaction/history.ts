import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { estimateTokens, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isObject, validOutput } from "./client.ts";
import { type Settings } from "./settings.ts";
import { type Item, splitPrefix } from "./split.ts";

export const checkpointType = "pi-pkg:partial-compaction";

interface Checkpoint {
  model: string;
  count: number;
  digest: string;
  output: Item[];
  pinned: number[];
}

function fingerprint(input: Item[], count: number) {
  return createHash("sha256").update(JSON.stringify(input.slice(0, count))).digest("hex");
}

function matches(data: unknown, model: string, input: Item[]): data is Checkpoint {
  if (!isObject(data) || data.model !== model || !validOutput(data.output)) return false;
  const { count, pinned } = data;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 && count <= input.length &&
    Array.isArray(pinned) && pinned.every((n, i) => Number.isInteger(n) && n >= 0 && n < count && (!i || n > pinned[i - 1])) &&
    data.digest === fingerprint(input, count);
}

// Standalone compaction rejects configuration_update and doesn't restore
// additional_tools. Rebuild the state at the cut, never from the untouched tail.
function restorePrefix(output: Item[], raw: Item[], count: number, codex: boolean) {
  const restored = [...output];
  const config: Item = { type: "configuration_update" };
  for (let i = 0; i < count; i++) {
    const item = raw[i]!;
    if (item.type === "additional_tools") {
      if (!output.some((o) => o.type === item.type && isDeepStrictEqual(o.tools, item.tools))) restored.push(item);
    } else if (codex && (item.role === "developer" || item.role === "system")) {
      // Codex streams only the checkpoint, not Pi's instructions or later prompt patches.
      restored.push(item);
    }
    if (item.type !== "configuration_update") continue;
    if (isObject(item.reasoning) && item.reasoning.effort != null) config.reasoning = item.reasoning;
    if (isObject(item.text) && item.text.format != null) config.text = item.text;
  }
  if (config.reasoning || config.text) restored.push(config);
  return restored;
}

// Count only additions. An intervening request may have used another model or
// the full transcript with this module disabled, so its input is not a baseline.
function addedTokens(session: ExtensionContext["sessionManager"], marker: number) {
  const added = new Set(session.getBranch().slice(marker + 1).map((e) => e.id));
  let tokens = 0;
  for (const entry of session.buildSessionProjection().entries) {
    if (!added.has(entry.sourceEntry.id)) continue;
    for (const message of entry.messages) {
      if (message.role === "assistant") {
        if (message.stopReason === "error" || message.stopReason === "aborted") continue;
        tokens += message.usage.output || estimateTokens(message);
      } else {
        tokens += estimateTokens(message);
      }
    }
  }
  return tokens;
}

export function projectHistory(raw: Item[], model: string, session: ExtensionContext["sessionManager"]) {
  const branch = session.getBranch();
  const marker = branch.findLastIndex((e) => e.type === "compaction" || (e.type === "custom" && e.customType === checkpointType));
  const entry = branch[marker];
  const previous = entry?.type === "custom" && matches(entry.data, model, raw) ? entry.data : undefined;
  const codex = model.startsWith("openai-codex/");
  const restored = previous ? restorePrefix(previous.output, raw, previous.count, codex) : [];
  const recent = previous ? [...previous.pinned.map((i) => raw[i]!), ...raw.slice(previous.count)] : raw;
  return {
    input: previous ? [...restored, ...recent] : raw,
    plan(tokens: number, settings: Settings) {
      if (tokens < settings.thresholdTokens) return;
      if (previous && settings.hysteresisTokens && addedTokens(session, marker) < settings.hysteresisTokens) return;
      const split = splitPrefix(recent, settings.keepRecentTokens, settings.keepLastToolCall);
      if (!split) return;
      const tail = recent.slice(split.cut);
      const count = raw.length - tail.length;
      if (count <= (previous?.count ?? 0)) return;
      // Save indexes into the verified raw prefix, not a second copy of large tool results.
      const protectedItems = new Set(split.pinned);
      const pinned = raw.slice(0, count).flatMap((item, i) => protectedItems.has(item) ? [i] : []);
      const digest = fingerprint(raw, count);
      return {
        prefix: [...restored, ...split.prefix].filter((item) => item.type !== "configuration_update"),
        checkpoint: (output: Item[]): Checkpoint => ({ model, count, digest, output, pinned }),
        replay: (output: Item[]) => [...restorePrefix(output, raw, count, codex), ...split.pinned, ...tail],
      };
    },
  };
}
