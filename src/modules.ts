import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readPreferences, savePreference } from "./preferences.ts";

export function canReadProject(pi: ExtensionAPI, ctx: ExtensionContext) {
  return ctx.isProjectTrusted() && pi.getActiveTools().includes("read") &&
    pi.getAllTools().some(tool => tool.name === "read" && tool.sourceInfo.source === "builtin");
}

export interface PkgModule {
  id: string;
  description: string;
  defaultEnabled: boolean;
  /** Attach the module and return a function that removes its hooks and UI. */
  activate(pi: ExtensionAPI, ctx?: ExtensionContext): () => void;
}

export interface ModuleSwitch {
  readonly id: string;
  readonly description: string;
  readonly enabled: boolean;
  toggle(ctx?: ExtensionContext): void;
}

export function createSwitches(pi: ExtensionAPI, modules: PkgModule[], path: string): ModuleSwitch[] {
  if (new Set(modules.map((mod) => mod.id)).size !== modules.length) {
    throw new Error("pi-pkg module IDs must be unique");
  }
  const preferences = readPreferences(path);
  return modules.map(({ id, description, defaultEnabled, activate }) => {
    const enabled = Object.hasOwn(preferences, id) ? preferences[id] : defaultEnabled;
    let deactivate = enabled ? activate(pi) : undefined;
    pi.on("session_shutdown", () => deactivate?.());

    return {
      id,
      description,
      get enabled() { return deactivate !== undefined; },
      toggle(ctx) {
        if (deactivate) {
          savePreference(path, id, false);
          deactivate();
          deactivate = undefined;
        } else {
          const undo = activate(pi, ctx);
          try {
            savePreference(path, id, true);
            deactivate = undo;
          } catch (error) {
            undo();
            throw error;
          }
        }
      },
    };
  });
}
