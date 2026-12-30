import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;

export function selectableModels(ctx: ExtensionContext) {
  return ctx.scopedModels.length ? ctx.scopedModels.map(s => s.model) : ctx.modelRegistry.getAvailable();
}
