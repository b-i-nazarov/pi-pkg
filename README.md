# pi-pkg

One [Pi](https://pi.dev) extension, independently switchable modules. Open `/pkg` to see what each module does and change it without restarting Pi.

```text
pi-pkg  1/3 enabled

› [on]  openai-web-search
        Let GPT search the live web through OpenAI or Codex when needed.
  [off] agent-memory
        Share local Git memory, recall, warnings and plans across Pi sessions.
  [off] partial-compaction
        Compact older OpenAI or Codex history, keeping recent turns and the latest tool results.

↑↓ move · Space toggle & save · Enter/Esc close
```

## Install and update

Install once from GitHub. The default branch is `main`.

```sh
pi install git:github.com/b-i-nazarov/pi-pkg
```

After new commits land on `main`:

```sh
pi update --extensions
```

Run `/reload` in any already-open Pi session, or start a new one. Updates use Pi's package manager, not a background updater or an npm release. Only install extensions you trust: they run with Pi's permissions.

To remove the package: `pi remove git:github.com/b-i-nazarov/pi-pkg`.

## Modules

### `openai-web-search` · on by default

Gives GPT the option to use [OpenAI's hosted web search](https://developers.openai.com/api/docs/guides/tools-web-search/) within the current request, alongside Pi's tools. Pi supplies its existing login. No second model call, separate search API key, browser, or Codex CLI is needed.

Try: **“Search the web for the latest stable Node.js release. Cite the official release page.”**

- Targets `gpt-*` on `openai-codex` (Codex Responses) and `openai` (OpenAI Responses). Other providers are untouched. The model and account must support hosted search.
- Adds `{ "type": "web_search", "external_web_access": true }`. This allows live access; GPT decides when to search. Search queries can leave your conversation, and provider usage limits or fees may apply.
- Skips requests with no active Pi tools, explicit non-auto tool selection, or an existing search declaration. Turning the module off only removes **this package's** integration.
- Shows **Searching the web…** in the footer when the provider streams search activity. Links in the model's answer appear as usual. The package doesn't store a separate search log or render a Codex-style sources panel.

### `agent-memory` · off by default

Share versioned Markdown notes, facts, a journal and project plans across local Pi sessions. Turn it on with `/pkg`, then check `/recall-status`. The module creates four dedicated Git repositories under `~/agent-memory`, guards writes and requires `recall` or an explicit skip before other Pi tools on each user request. It never pushes the stores. Optionally set `AGENT_MEMORY_MIRROR` to a separate, trusted Git clone to include read-only references from its fetched shared and per-device snapshots in `recall`. See [mirror setup](docs/agent-memory.md#read-only-mirror).

**Before enabling:** recall sends candidate summaries and part of the current prompt to the session model in an additional call. QMD provides optional on-device vector search; keyword search works without it. Read the [setup, tool examples and privacy notes](docs/agent-memory.md) before using it with sensitive data.

### `partial-compaction` · off by default

Enable with **`/pkg` → `partial-compaction` → Space**. This makes a separate [native compact request](https://developers.openai.com/api/docs/guides/compaction/) using the active Pi login on the official OpenAI or Codex Responses endpoint. The selected boundary waits for that request; usage limits, costs and a prompt cache miss may apply. Custom endpoints and other providers are skipped.

Optional settings: `~/.pi/agent/pi-pkg/partial-compaction.json` (relative to your Pi agent directory). Create the directory if needed. Omit any field to use its default and run `/reload` after editing.

```json
{
  "thresholdTokens": 200000,
  "trigger": "prompt",
  "hysteresisTokens": 100000,
  "keepRecentTokens": 50000,
  "keepLastToolCall": true,
  "timeoutMs": 300000
}
```

- `prompt` checks before a request that consumes human input (interactive or RPC), not ordinary tool continuations. `turn_end` checks after each completed Pi turn, including tool turns. It compacts the older part of that turn's request; the new answer and tool results stay intact too.
- Pi's context usage must reach `thresholdTokens`. After a successful compaction, **also** require `hysteresisTokens` of new messages on that branch. Growth uses reported assistant output tokens and Pi's estimates for other content, including tool results. For example, if 125k remain, the next check can compact at roughly 225k. Set hysteresis to `0` to use the threshold alone. Token settings are integers; threshold and retention must be positive.
- `timeoutMs` limits the entire compact request, including authentication and streaming. The default is 5 minutes; use an integer from `1` to `2147483647` milliseconds. The footer shows elapsed time and the limit, for example `Compacting older context… 2:05 / 5:00`. A timeout keeps the previous context and allows another attempt at the next eligible trigger.
- Recent tokens are estimated from content, not encrypted data or image file size. Retention rounds up to whole response groups. By default, even older calls are kept with their results, reasoning and parallel siblings if they are the latest for a tool name, namespace and call type. These groups follow the compacted output in their original order, before the untouched tail. If no safe, useful prefix remains, no request is sent.
- Pi's raw history stays intact. A custom session entry stores the compacted window (which can include retained messages alongside encrypted state) and references to protected calls. Replay requires the same model and matching history on the active branch. A failed compact request keeps the previous context. Disabling the module stops replay and exposes the original Pi context again.
- In the session JSONL, successful `pi-pkg:partial-compaction` entries include `durationMs`, `timeoutMs`, the trigger, context token count and number of prefix items. `pi-pkg:partial-compaction-failure` records the same measurements, model, safe reason, last phase and HTTP status if available. Failure records contain no prompt or response text and never replace a checkpoint. Cancelling a turn or disabling the module is not a failure.
- This does **not** replace Pi's `/compact`, automatic compaction or overflow recovery. Pi may compact first near the model's limit. For prompt-only checks, leave headroom for long runs between prompts.

## Preferences

`/pkg` is an interactive terminal command. Use **↑/↓** to select a module and **Space** to switch it on or off. Each change applies immediately to subsequent requests and saves automatically. **Enter** or **Esc** closes the list without undoing changes.

Overrides are stored outside the Git checkout in `~/.pi/agent/pi-pkg.json` (or your custom Pi agent directory). For example, to disable search:

```json
{
  "openai-web-search": false
}
```

Omitted keys use the module defaults. Use `/reload` after hand-editing this file or to pick up changes in another running Pi instance. Invalid preferences are rejected rather than overwritten.

## Development

Tested with Pi 1.11.0 and Node.js 22.23. Pi loads TypeScript directly; the package has no bundled runtime dependencies. Use a separate working clone, not Pi's managed checkout, which updates can reset.

```sh
git clone https://github.com/b-i-nazarov/pi-pkg.git
cd pi-pkg
npm ci --ignore-scripts
npm run check             # TypeScript + offline tests
pi -ne -e ./src/index.ts  # try this checkout without loading the installed copy
```

### Add a module

Create `src/modules/my-module.ts` and add the exported object to the `modules` array in [src/index.ts](src/index.ts). The picker and preference store use this same list.

```ts
import type { PkgModule } from "../modules.ts";

export const modelNotice: PkgModule = {
  id: "model-notice",
  description: "Show a notification when the active model changes.",
  defaultEnabled: false,
  activate(pi) {
    return pi.on("model_select", ({ model }, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(`Selected ${model.id}`, "info");
    });
  },
};
```

Keep IDs unique and stable. `activate` runs on startup if enabled, and again each time a module is switched on. The optional second argument supplies the current context when enabling from `/pkg`; startup activation gets it in `session_start`. Return a cleanup function that removes listeners and clears any UI on disable or shutdown. `pi.on()` already returns an unsubscribe function. Avoid registering permanent commands or shortcuts repeatedly inside `activate`.
