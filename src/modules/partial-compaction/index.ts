import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, type InputEvent } from "@earendil-works/pi-coding-agent";
import type { PkgModule } from "../../modules.ts";
import { CompactionError, type CompactionProgress, compactPrefix, isObject, supportsCompaction } from "./client.ts";
import { checkpointType, projectHistory } from "./history.ts";
import { readSettings, type Settings } from "./settings.ts";
import type { Item } from "./split.ts";

function modelKey({ model }: ExtensionContext) {
  return model && supportsCompaction(model) ? `${model.provider}/${model.id}` : undefined;
}

function clock(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function activatePartialCompaction(pi: ExtensionAPI, settings: Settings) {
  const lifetime = new AbortController();
  const pending: Pick<InputEvent, "source" | "text" | "streamingBehavior">[] = [];
  let humanPrompt = false;
  let firstRequest = false;
  let finishTurn: ((ctx: ExtensionContext) => Promise<Item[] | undefined>) | undefined;

  async function compact(ctx: ExtensionContext, key: string, payload: Item, history: ReturnType<typeof projectHistory>) {
    const { model, signal: turn } = ctx;
    if (!model || modelKey(ctx) !== key || lifetime.signal.aborted || turn?.aborted) return;
    const tokens = ctx.getContextUsage()?.tokens;
    if (tokens == null) return;
    const plan = history.plan(tokens, settings);
    if (!plan) return;
    const { timeoutMs, trigger } = settings;
    const deadline = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, deadline.signal, ...(turn ? [turn] : [])]);
    const progress: CompactionProgress = { phase: "preparing" };
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const details = () => ({ trigger, contextTokens: tokens, prefixItems: plan.prefix.length, timeoutMs, durationMs: elapsed() });
    const ui = ctx.hasUI ? ctx.ui : undefined;
    const limit = timeoutMs % 1000 ? `${timeoutMs} ms` : clock(timeoutMs);
    const update = () => ui?.setStatus(checkpointType, `Compacting older context… ${clock(elapsed())} / ${limit}`);
    const timeout = setTimeout(() => deadline.abort(), timeoutMs);
    const ticker = ui ? setInterval(update, 1000) : undefined;
    let result;
    try {
      update();
      result = await compactPrefix(ctx, payload, plan.prefix, signal, progress);
      if (signal.aborted || modelKey(ctx) !== key) return;
      pi.appendEntry(checkpointType, { ...plan.checkpoint(result.output), ...details() });
    } catch (error) {
      if (lifetime.signal.aborted || turn?.aborted || modelKey(ctx) !== key) return;
      let reason = error instanceof CompactionError ? error.message : "request failed";
      if (deadline.signal.aborted) reason = "timeout";
      else if (result) reason = "could not save checkpoint";
      const message = reason === "timeout" ? `timed out after ${limit}` : reason;
      ui?.notify(`Partial compaction failed (${message}). Keeping the previous context.`, "warning");
      // A failed attempt must never shadow the last usable checkpoint or break its replay.
      try {
        pi.appendEntry(`${checkpointType}-failure`, { model: key, ...details(), ...progress, reason });
      } catch {
        ui?.notify("Could not save partial compaction diagnostics.", "warning");
      }
      return;
    } finally {
      clearTimeout(timeout);
      clearInterval(ticker);
      ui?.setStatus(checkpointType, undefined);
    }
    if (result.usage) {
      try {
        pi.appendUsage({ kind: "partial-compaction", provider: model.provider, model: model.id, usage: result.usage });
      } catch {
        ui?.notify("Compacted context, but could not record usage.", "warning");
      }
    }
    return plan.replay(result.output);
  }

  const remove = [
    pi.on("input", ({ source, text, streamingBehavior }) => {
      if (!streamingBehavior) pending.length = 0;
      const followUp = pending.findIndex((p) => p.streamingBehavior === "followUp");
      const index = streamingBehavior === "steer" && followUp >= 0 ? followUp : pending.length;
      pending.splice(index, 0, { source, text, streamingBehavior });
    }),
    pi.on("turn_start", () => {
      firstRequest = true;
      humanPrompt = false;
      finishTurn = undefined;
    }),
    pi.on("message_start", ({ message }) => {
      if (message.role !== "user" || !pending.length) return;
      // Pi delivers steering before follow-ups. Match the actual message first;
      // use queue order for input expanded by skills or prompt templates.
      const text = typeof message.content === "string" ? message.content : message.content.find((p) => p.type === "text")?.text;
      const index = pending.findIndex((p) => p.text === text);
      const [delivered] = pending.splice(Math.max(0, index), 1);
      if (delivered!.source !== "extension") humanPrompt = true;
    }),
    pi.on("before_provider_request", async ({ payload }, ctx) => {
      const first = firstRequest;
      firstRequest = false;
      const key = modelKey(ctx);
      if (!key || !isObject(payload) || payload.model !== ctx.model?.id || payload.previous_response_id ||
          payload.context_management || !Array.isArray(payload.input) || !payload.input.every(isObject)) return;
      const raw = payload.input;
      const history = projectHistory(raw, key, ctx.sessionManager);
      let input = history.input;
      if (first && settings.trigger === "turn_end") {
        // Pi has no serialized response yet. The entire new turn stays outside the cut.
        finishTurn = (end) => compact(end, key, payload, history);
      } else if (first && humanPrompt) {
        input = await compact(ctx, key, payload, history) ?? input;
      }
      if (input !== raw) return { ...payload, input };
    }),
    pi.on("agent_settled", () => {
      pending.length = 0;
      humanPrompt = firstRequest = false;
      finishTurn = undefined;
    }),
  ];
  if (settings.trigger === "turn_end") {
    remove.push(pi.on("turn_end", async ({ outcome, entries }, ctx) => {
      const finish = finishTurn;
      finishTurn = undefined;
      if (outcome === "completed" && !entries.some((e) => e.type === "compaction" || e.type === "context_edit")) {
        await finish?.(ctx);
      }
    }));
  }
  return () => {
    lifetime.abort();
    for (const off of remove) off();
    finishTurn = undefined;
  };
}

export const partialCompaction: PkgModule = {
  id: "partial-compaction",
  description: "Compact older OpenAI or Codex history, keeping recent turns and the latest tool results.",
  defaultEnabled: false,
  activate(pi) {
    return activatePartialCompaction(pi, readSettings(join(getAgentDir(), "pi-pkg", "partial-compaction.json")));
  },
};
