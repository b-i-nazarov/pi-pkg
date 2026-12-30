import type { ImageContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DraftImages } from "./clipboard.ts";

export interface Activity { text: string; running: Map<string, string> }
export interface Question { text: string; images: ImageContent[] }
export interface Exchange { question: string; imageCount: number; answer: string }
export interface Thread {
  provider: string;
  draft: string;
  images: DraftImages;
  turns: Exchange[];
  references: Set<string>;
}

export function clip(text: string, limit: number) {
  if (text.length <= limit) return text;
  const notice = " …[truncated]… ";
  if (limit <= notice.length) return notice.slice(0, Math.max(0, limit));
  const tail = Math.floor((limit - notice.length) / 4);
  return text.slice(0, limit - notice.length - tail) + notice + (tail ? text.slice(-tail) : "");
}

export function sanitize(text: string) {
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "�")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|authorization|password|secret|token)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[redacted]");
}

function visible(content: string | readonly { type: string; text?: string }[]) {
  return typeof content === "string" ? content : content.filter(c => c.type === "text").map(c => c.text).join("\n");
}

/** Serialize evidence, never replay another model's tool calls or private blocks. */
export function recent(ctx: ExtensionContext, activity: Activity, limit: number) {
  const { messages } = ctx.sessionManager.buildSessionProjection();
  const goal = messages.findLast(m => m.role === "user");
  const pending = [...activity.running.values()].slice(0, 20).join(", ");
  const status = [ctx.isIdle() ? "Idle" : "Active", pending && `Running: ${pending}`,
    activity.text && `Streaming: ${activity.text}`].filter(Boolean).join("\n");
  const header = clip(sanitize(status), Math.floor(limit / 6)) + "\n" + (goal ?
    "Latest user goal: " + clip(sanitize(visible(goal.content)), Math.floor(limit / 4)) + "\n" : "");
  let remaining = limit - header.length;
  const rows: string[] = [];
  const results = new Map<string, ToolResultMessage>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m === goal) continue;
    if (m.role === "toolResult") { results.set(m.toolCallId, m); continue; }
    let line = "";
    if (m.role === "assistant") {
      const parts: string[] = [];
      for (const block of m.content) {
        if (block.type === "text") parts.push(block.text);
        if (block.type !== "toolCall") continue;
        const result = results.get(block.id);
        const state = result ? result.isError ? "error" : "ok" : activity.running.has(block.id) ? "pending" : "no result";
        const args = JSON.stringify(block.arguments, (key, value) =>
          /password|token|secret|authorization|api[_-]?key|base64/i.test(key) ? "[redacted]" : value);
        parts.push(`${block.name} [${state}] ${clip(sanitize(args), 800)}` + (result ? ` → ${clip(sanitize(visible(result.content)), 1500)}` : ""));
      }
      if (parts.length) line = "Assistant: " + parts.join("\n");
    } else if (m.role === "user" || (m.role === "custom" && m.display)) {
      line = `${m.role}: ${visible(m.content)}`;
    } else if (m.role === "bashExecution" && !m.excludeFromContext) {
      line = `Shell [${m.cancelled ? "cancelled" : m.exitCode ?? "unknown"}]: ${m.command}\n${clip(sanitize(m.output), 1500)}`;
    }
    if (!line) continue;
    if (remaining < 32) break;
    const row = clip(sanitize(line), remaining - 1);
    rows.push(row);
    remaining -= row.length + 1;
  }
  return header + rows.reverse().join("\n");
}

// The side chat stores only Q&A. Construct one replaceable evidence block for each send.
export function evidence(ctx: ExtensionContext, activity: Activity, plan: string | undefined, turns: Exchange[], budget: number) {
  const focused = clip(sanitize(plan ?? "None available"), Math.min(24000, Math.floor(budget / 4)));
  const previous: string[] = [];
  let left = Math.min(48000, Math.floor(budget / 3));
  for (let i = turns.length - 1; i >= 0 && left > 32; i--) {
    const turn = turns[i]!;
    const entry = clip(`Q: ${turn.question}${turn.imageCount ? " [images omitted]" : ""}\nA: ${turn.answer}`, left - 1);
    previous.push(entry);
    left -= entry.length + 1;
  }
  const chat = previous.reverse().join("\n");
  const history = recent(ctx, activity, Math.min(200000, budget - focused.length - chat.length - 128));
  return `Focused plan:\n${focused}\nMain session:\n${history}\nPrior BTW conversation:\n${chat}`;
}
