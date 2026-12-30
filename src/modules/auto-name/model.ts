import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelKey, selectableModels } from "../../models.ts";
import { saveJson } from "../../preferences.ts";

const current = "Use the current session model";

function preference(path: string): string | undefined {
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`Cannot read ${path}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => k !== "model") ||
      (value.model !== undefined && (typeof value.model !== "string" || !/^[^/\s]+\/\S+$/.test(value.model)))) {
    throw new Error(`Invalid ${path}: expected a model in provider/id format.`);
  }
  return value.model;
}

export function namingModel(ctx: ExtensionContext, path: string) {
  const key = preference(path);
  if (!key) return ctx.model;
  return selectableModels(ctx).find(model => modelKey(model) === key);
}

export async function chooseModel(ctx: ExtensionContext, path: string, signal: AbortSignal) {
  const saved = preference(path);
  const options = [current, ...selectableModels(ctx).map(modelKey).sort()];
  const pick = await ctx.ui.select(`First prompt goes to · ${saved ?? current}`, options, { signal });
  if (!pick || signal.aborted || !options.includes(pick)) return;
  if (preference(path) !== saved) throw new Error("Naming model changed elsewhere. Please choose again.");
  saveJson(path, pick === current ? {} : { model: pick });
}
