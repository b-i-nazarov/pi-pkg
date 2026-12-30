import { readFileSync } from "node:fs";
import { getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { saveJson } from "../../preferences.ts";

export const defaultMessage = "What is the main agent doing? Is it on track, and do I need to step in?";
interface Settings { model?: string; thinking?: string; defaultMessage?: string }
export interface Choice { model: Model<Api>; thinking: ModelThinkingLevel; prompt: string }
export const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;

export function settings(path: string): Settings {
  let json;
  try { json = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const invalid = new Error(`Invalid ${path}: expected model (provider/id), thinking and/or defaultMessage strings.`);
  let value;
  try { value = JSON.parse(json); } catch { throw invalid; }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.entries(value).some(([k, v]) => !["model", "thinking", "defaultMessage"].includes(k) || typeof v !== "string") ||
      (value.model !== undefined && !/^[^/\s]+\/\S+$/.test(value.model)) ||
      (value.thinking !== undefined && !/^(off|minimal|low|medium|high|xhigh|max)$/.test(value.thinking))) throw invalid;
  return value;
}

export async function choose(ctx: ExtensionContext, path: string, command: string, signal: AbortSignal): Promise<Choice | undefined> {
  const saved = settings(path);
  const models = ctx.scopedModels.length ? ctx.scopedModels.map(s => s.model) : ctx.modelRegistry.getAvailable();
  if (!models.length) throw new Error("No models available. Configure a provider in Pi first.");
  let model = models.find(m => modelKey(m) === saved.model);
  const selecting = command === "btw-model" || !model;
  if (selecting) {
    const options = models.map(modelKey).sort();
    const title = model ? `BTW model · ${saved.model}` : saved.model ? "BTW model unavailable · choose another" : "Choose a BTW model";
    const key = await ctx.ui.select(title, options, { signal });
    model = models.find(m => modelKey(m) === key);
  }
  if (!model || signal.aborted) return;
  const levels = getSupportedThinkingLevels(model);
  const preferred = modelKey(model) === saved.model ? saved.thinking : undefined;
  const scoped = ctx.scopedModels.find(s => s.model === model)?.thinkingLevel;
  let thinking = levels.find(l => l === preferred) ?? levels.find(l => l === scoped) ?? levels[0];
  if (command === "btw-thinking") {
    const level = await ctx.ui.select(`BTW thinking · ${modelKey(model)} · ${thinking}`, levels, { signal });
    thinking = levels.find(l => l === level);
  }
  if (!thinking || signal.aborted) return;
  if (selecting || command === "btw-thinking") {
    const latest = settings(path);
    if (latest.model !== saved.model) throw new Error("BTW model changed elsewhere. Please choose again.");
    saveJson(path, { ...latest, model: modelKey(model), thinking });
  }
  return { model, thinking, prompt: saved.defaultMessage ?? defaultMessage };
}
