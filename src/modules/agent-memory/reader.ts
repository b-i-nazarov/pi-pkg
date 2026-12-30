import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readReference, searchBranches } from "./branches.ts";
import { isPlan, renderCard, type Catalog } from "./documents.ts";
import { until } from "./recall.ts";
import type { Repository } from "./repository.ts";
import type { Stores } from "./store.ts";

interface Source {
  ready: Promise<void>;
  signal: AbortSignal;
  plan?: string;
  stores: Stores;
  catalog: Catalog;
  repository?: Repository;
}

export type MemoryReader = (ctx: ExtensionContext, references: Set<string>, signal: AbortSignal) => ReturnType<typeof openReader> | undefined;

// The main recall handler also runs a model, satisfies its recall gate and appends
// seen entries. A side conversation must do none of those things.
export function openReader(memory: Source, references: Set<string>, cancel: AbortSignal, enabled: () => boolean) {
  const signal = AbortSignal.any([memory.signal, cancel]);
  const { catalog, stores, repository } = memory;
  async function ready() {
    await until(memory.ready, signal);
    signal.throwIfAborted();
    if (!enabled()) throw new Error("Memory access disabled");
  }
  return {
    async plan() {
      await ready();
      const key = memory.plan;
      if (!key || !isPlan(key)) return;
      const source = stores.read(key);
      return source ? key + "\n" + source : undefined;
    },
    async search(query: string) {
      await ready();
      const cards = catalog.refresh();
      const local = catalog.search(query).slice(0, 6).map(key => renderCard(cards.get(key)!));
      if (repository) {
        try {
          const hits = await searchBranches(repository.git, { queries: [query] }, cards, AbortSignal.any([signal, AbortSignal.timeout(3000)]));
          for (const hit of hits.slice(0, 6)) {
            references.add(hit.key);
            local.push("- " + hit.location);
          }
        } catch {
          signal.throwIfAborted();
          local.push("Fetched branches unavailable.");
        }
      }
      return local.join("\n") || "No memory matches.";
    },
    async read(key: string) {
      await ready();
      if (repository && key.startsWith("origin/")) return readReference(repository.git, key, references, signal);
      if (!catalog.refresh().has(key)) throw new Error("Not a memory document");
      return stores.read(key) ?? "Document no longer exists.";
    },
  };
}
