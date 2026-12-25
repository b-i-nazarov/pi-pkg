import { cleanupSessionResources } from "@earendil-works/pi-ai";
import type { PkgModule } from "../modules.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasSearch(tools: unknown[]): boolean {
  return tools.some((tool) => {
    if (!isObject(tool)) return false;
    if (typeof tool.type === "string" && /^web_search(?:_|$)/.test(tool.type)) return true;
    if (tool.type === "namespace" && tool.name === "web" && Array.isArray(tool.tools)) {
      return tool.tools.some((member) => isObject(member) && member.name === "run");
    }
    return tool.name === "web_search" || tool.name === "web.run";
  });
}

// Returning undefined leaves the request (including earlier extensions' edits) alone.
export function withWebSearch(payload: unknown) {
  if (!isObject(payload) || (payload.tool_choice !== undefined && payload.tool_choice !== "auto")) return;
  const tools = payload.tools === undefined ? [] : payload.tools;
  if (!Array.isArray(tools) || hasSearch(tools)) return;

  // Pi also declares tools inside the transcript on newer Responses models.
  if (Array.isArray(payload.input) && payload.input.some((item) =>
    isObject(item) && (item.type === "additional_tools" || item.type === "tool_search_output") &&
    Array.isArray(item.tools) && hasSearch(item.tools)
  )) return;

  return { ...payload, tools: [...tools, { type: "web_search", external_web_access: true }] };
}

export const openaiWebSearch: PkgModule = {
  id: "openai-web-search",
  description: "Let GPT search the live web through OpenAI or Codex when needed.",
  defaultEnabled: true,
  activate(pi) {
    let injected = false;
    let hideStatus: (() => void) | undefined;
    function clearStatus() {
      hideStatus?.();
      hideStatus = undefined;
    }

    // /reload keeps Pi's socket alive. A /pkg activation after startup doesn't
    // get session_start at all, so assume the connection may already be in use.
    let reconnect = true;
    const removeStart = pi.on("session_start", ({ reason }) => {
      reconnect = reason === "reload";
    });
    const removeRequest = pi.on("before_provider_request", ({ payload }, { model, sessionManager }) => {
      injected = false;
      if (!model) return;
      const codex = model.provider === "openai-codex" && model.api === "openai-codex-responses";
      const openai = model.provider === "openai" && model.api === "openai-responses";
      if (!codex && !openai) return;
      const eligible = model.id.startsWith("gpt-") && pi.getActiveTools().length > 0;
      const updated = eligible ? withWebSearch(payload) : undefined;

      if (codex) {
        // Codex can reject a hosted tool added after a client tool call on the
        // same WebSocket. Drop only this session's cached state before sending.
        if (updated && reconnect && pi.getSettings().transport !== "sse") {
          const id = sessionManager.getSessionId();
          if (id) cleanupSessionResources(id); // No ID would clear ALL sessions.
        }
        reconnect = !updated;
      }
      injected = updated !== undefined;
      return updated;
    });

    const removeProgress = pi.on("provider_stream_event", ({ data }, ctx) => {
      if (!injected || !ctx.hasUI || !isObject(data)) return;
      if (data.type === "response.web_search_call.in_progress") {
        ctx.ui.setStatus("pi-pkg:web", "Searching the web…");
        hideStatus = () => ctx.ui.setStatus("pi-pkg:web", undefined);
      } else if (data.type === "response.web_search_call.completed") {
        clearStatus();
      }
    });
    const removeCleanup = pi.on("agent_settled", clearStatus);
    return () => {
      removeStart();
      removeRequest();
      removeProgress();
      removeCleanup();
      clearStatus();
    };
  },
};
