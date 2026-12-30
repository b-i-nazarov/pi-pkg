import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PkgModule } from "../../modules.ts";
import { herdrReporter } from "./herdr.ts";
import { chooseModel, namingModel } from "./model.ts";
import { generate } from "./title.ts";

export function autoName(
  pi: ExtensionAPI,
  path = join(getAgentDir(), "pi-pkg", "auto-name.json"),
  report: (name: string | undefined) => void | Promise<void> = herdrReporter(),
): PkgModule {
  let active: AbortController | undefined;
  pi.registerCommand("auto-name-model", {
    description: "Choose a model to name new Pi sessions from the first prompt",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") return;
      if (!active) return ctx.ui.notify("Enable auto-name in /pkg first.", "warning");
      try { await chooseModel(ctx, path, active.signal); }
      catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Cannot choose naming model.", "error"); }
    },
  });

  return {
    id: "auto-name", defaultEnabled: false,
    description: "Name new sessions from the first prompt. Extra call to the current model or /auto-name-model.",
    activate(api, initial) {
      const lifetime = active = new AbortController();
      let session: string | undefined;
      let pending: string | undefined;
      let eligible = false;
      let request: AbortController | undefined;

      function cancel() {
        eligible = false;
        pending = undefined;
        request?.abort();
        request = undefined;
      }

      function start(ctx: ExtensionContext, existing = false) {
        cancel();
        if (ctx.mode !== "tui") return;
        session = ctx.sessionManager.getSessionId();
        const name = api.getSessionName();
        report(name);
        eligible = !existing && !name && !ctx.sessionManager.getEntries().some(entry =>
          entry.type === "session_info" || (entry.type === "message" && entry.message.role === "user"));
      }

      async function nameSession(ctx: ExtensionContext, text: string) {
        const current = request = new AbortController();
        const valid = () => !current.signal.aborted && session === ctx.sessionManager.getSessionId() && !api.getSessionName();
        try {
          // Let Pi finish delivering the prompt before starting any naming work.
          await setImmediate(undefined, { signal: current.signal });
          if (!valid()) return;
          const model = namingModel(ctx, path);
          if (!model) return ctx.ui.notify("Naming model unavailable. Choose one with /auto-name-model.", "warning");
          const result = await generate(ctx, model, text, current.signal);
          if (!valid()) return;
          api.appendUsage({ kind: "auto-name", provider: model.provider, model: model.id, usage: result.usage });
          if (!result.name) throw new Error("Invalid name");
          if (valid()) api.setSessionName(result.name);
        } catch {
          if (valid()) ctx.ui.notify("Could not name this session. Use /name or check /auto-name-model.", "warning");
        } finally {
          if (request === current) request = undefined;
        }
      }

      if (initial) start(initial);
      const off = [
        api.on("session_start", (event, ctx) => start(ctx, event.reason === "fork" || event.reason === "resume")),
        api.on("session_info_changed", (event, ctx) => {
          if (ctx.mode !== "tui") return;
          cancel();
          report(event.name);
        }),
        api.on("session_tree", cancel),
        api.on("input", event => {
          if (!eligible || event.streamingBehavior) return;
          pending = event.source === "interactive" ? event.text : undefined;
        }),
        // A later input handler can consume or redact the input. Only name an
        // unchanged, delivered prompt; CLI @file contents are embedded in text.
        api.on("message_end", ({ message }, ctx) => {
          if (!eligible || message.role !== "user" || !pending) return;
          const text = pending;
          cancel();
          const delivered = typeof message.content === "string" ? message.content :
            message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
          if (text !== delivered || !text.trim() || /<file\s+name=/i.test(text)) return;
          if (ctx.sessionManager.getSessionId() === session && !api.getSessionName()) void nameSession(ctx, text);
        }),
      ];
      return () => {
        off.forEach(remove => remove());
        lifetime.abort();
        active = undefined;
        cancel();
        if (session) return report(undefined);
      };
    },
  };
}
