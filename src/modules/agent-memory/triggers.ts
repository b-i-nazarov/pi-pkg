import type { ClassifierQuestion } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { renderCard, terms, type Card, type Catalog, type Vocabulary } from "./documents.ts";
import { claim, until } from "./recall.ts";
import { expand } from "./store.ts";

function question(instructions: string): ClassifierQuestion {
  return { type: "bool", instructions, criteria: { true: "Yes", false: "No" } };
}
const questions = {
  topic: question("Is the note about the same topic as this operation?"),
  actionable: question("Does the note contain something the agent would act on?"),
  specific: question("Does the note warn about this specific action?"),
};

export function matching(v: Vocabulary, name: string, input: Record<string, unknown>) {
  const command = name === "bash" ? input.command : name === "codemode" ? input.script ?? input.code : undefined;
  const text = `${name} ${Object.values(input).map(value => typeof value === "string" ? value : JSON.stringify(value)).join(" ")}`;
  const tags: string[] = [];
  for (const [tag, rules] of v.triggers) {
    const matched = rules.some(({ type, pattern }) => {
      if (type === "tool") return name === pattern;
      if (type === "path") return text.includes(pattern) || (pattern.startsWith("~/") && text.includes(expand(pattern)));
      return typeof command === "string" && new RegExp(pattern).test(command.slice(0, 16_384));
    });
    if (matched) tags.push(tag);
  }
  return { tags, text: text.slice(0, 2000) };
}

export function scorer(pi: ExtensionAPI, ctx: ExtensionContext) {
  const configured = process.env.AGENT_MEMORY_CLASSIFIER;
  if (!configured) return undefined;
  const [provider, ...id] = configured.split("/");
  const model = ctx.modelRegistry.findOfType("classifier", provider!, id.join("/"));
  if (!model) throw new Error(`Unknown Pi classifier: ${configured}`);
  return async (text: string, card: Card, signal: AbortSignal) => {
    const result = await ctx.modelRegistry.classify(model, { state: { operation: text, note: renderCard(card) }, questions }, { signal });
    if (result.usage && !signal.aborted) pi.appendUsage({ kind: "memory-trigger", provider: model.provider, model: model.id, usage: result.usage });
    if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? "Classifier failed");
    return Object.keys(questions).reduce((sum, key) => {
      const answer = result.answers[key];
      return sum + (answer?.type === "bool" ? answer.probability : 0);
    }, 0) / 3;
  };
}

type Score = ReturnType<typeof scorer>;
export class Warnings {
  private controller = new AbortController();
  private work: Promise<Card[][]>;
  constructor(tags: string[], text: string, catalog: Catalog, seen: Set<string>, score: Score,
    report: (error: unknown) => void, timeout = 15_000) {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeout)]);
    // Defer all disk access until the original tool has been admitted.
    this.work = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const cards = [...catalog.refresh().values()].filter(c => !seen.has(c.key) && ["gotcha", "convention", "procedure"].includes(c.kind));
      const words = new Set(terms(text));
      const ranked = cards.map(card => {
        const common = terms(`${card.title} ${card.summary}`).filter(term => words.has(term)).length;
        return { card, common };
      }).sort((a, b) => b.common - a.common);
      return Promise.all(tags.map(async tag => {
        const candidates = ranked.filter(c => c.card.tags.includes(tag)).slice(0, 20);
        if (!score) return candidates.filter(c => c.common).map(c => c.card);
        const scores = await Promise.all(candidates.map(async ({ card }) => ({ card, score: await score(text, card, signal) })));
        return scores.filter(c => c.score >= 0.3).sort((a, b) => b.score - a.score).map(c => c.card);
      }));
    }).catch(error => { if (!signal.aborted) report(error); return []; });
    this.work = until(this.work, signal).catch(() => []);
  }
  cancel() { this.controller.abort(); }
  async deliver(seen: Set<string>, wait = 3000) {
    try {
      const results = await until(this.work, AbortSignal.any([this.controller.signal, AbortSignal.timeout(wait)]));
      return results.flatMap(cards => claim(cards, seen, 2));
    } catch { return []; }
    finally { this.cancel(); }
  }
}
