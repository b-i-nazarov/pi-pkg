import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PkgModule } from "../../modules.ts";
import type { MemoryReader } from "../agent-memory/reader.ts";
import { DraftImages } from "./clipboard.ts";
import type { Activity, Thread } from "./context.ts";
import { BtwOverlay } from "./overlay.ts";
import { answer } from "./run.ts";
import { choose } from "./settings.ts";

const commands = {
  btw: "Ask about the current session in a read-only side chat",
  "btw-new": "Start a fresh BTW conversation about this session",
  "btw-model": "Choose a separate model for BTW",
  "btw-thinking": "Choose the BTW model’s thinking level",
};

export function btw(pi: ExtensionAPI, reader: MemoryReader, path = join(getAgentDir(), "pi-pkg", "btw.json")): PkgModule {
  let active: AbortController | undefined;
  let popup: BtwOverlay | undefined;
  let thread: Thread | undefined;
  let opening = false;
  const activity: Activity = { text: "", running: new Map() };
  function clearActivity() {
    activity.text = "";
    activity.running.clear();
  }
  function reset() {
    active?.abort();
    active = undefined;
    popup?.close();
    thread?.images.clear();
    thread = undefined;
    clearActivity();
  }

  async function open(command: string, ctx: ExtensionContext) {
    if (ctx.mode !== "tui") return ctx.ui.notify(`/${command} requires Pi's interactive terminal.`, "warning");
    if (!active) return ctx.ui.notify("Enable btw in /pkg first.", "warning");
    if (opening) return;
    const { signal } = active;
    opening = true;
    try {
      const choice = await choose(ctx, path, command, signal);
      if (!choice || signal.aborted) return;
      if (thread && thread.provider !== choice.model.provider) {
        thread.turns = [];
        thread.references.clear();
        thread.provider = choice.model.provider;
        ctx.ui.notify("BTW provider changed. Previous conversation cleared; unsent draft kept.", "info");
      }
      if (command === "btw-model" || command === "btw-thinking") return;
      if (!thread || command === "btw-new") {
        thread?.images.clear();
        thread = { provider: choice.model.provider, draft: choice.prompt, images: new DraftImages(), turns: [], references: new Set() };
      }
      const chat = thread;
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        const ui = new BtwOverlay(tui, theme, keys, choice, chat, done, (request, update, cancel) =>
          answer({ pi, ctx, choice, activity, reader, chat }, request, update, cancel));
        popup = ui;
        if (signal.aborted) ui.close();
        return ui;
      }, { overlay: true, overlayOptions: { anchor: "right-center", width: "50%", minWidth: 54, margin: 1 } });
    } catch (error) {
      if (!signal.aborted) ctx.ui.notify(`BTW: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      popup = undefined;
      opening = false;
    }
  }

  for (const [name, description] of Object.entries(commands)) {
    pi.registerCommand(name, { description, handler: (_args, ctx) => open(name, ctx) });
  }
  return {
    id: "btw", defaultEnabled: false,
    description: "Ask a separate model about the current session, files and plan in a read-only side chat.",
    activate(api) {
      active = new AbortController();
      const remove = [
        api.on("session_tree", () => { reset(); active = new AbortController(); }),
        api.on("message_update", ({ assistantMessageEvent: event }) => {
          if (event.type === "text_delta") activity.text = (activity.text + event.delta).slice(-8000);
        }),
        api.on("message_end", ({ message }) => { if (message.role === "assistant") activity.text = ""; }),
        api.on("tool_execution_start", event => { activity.running.set(event.toolCallId, event.toolName); }),
        api.on("tool_execution_end", event => { activity.running.delete(event.toolCallId); }),
        api.on("agent_end", clearActivity),
      ];
      return () => { remove.forEach(off => off()); reset(); };
    },
  };
}
