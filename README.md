# pi-pkg

One [Pi](https://pi.dev) extension, independently switchable modules. Open `/pkg` to see what each module does and change it without restarting Pi.

```text
pi-pkg  1/5 enabled

› [on]  openai-web-search
        Let GPT search the live web through OpenAI or Codex when needed.
  [off] agent-memory
        Share Git memory, recall, warnings and plans across Pi sessions, with optional device sync.
  [off] partial-compaction
        Compact older OpenAI or Codex history, keeping recent turns and the latest tool results.
  [off] btw
        Ask a separate model about the current session, files and plan in a read-only side chat.
  [off] auto-name
        Name new sessions from the first prompt. Extra call to the current model or /auto-name-model.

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

Share notes, facts, a journal and project plans across Pi sessions. Turn it on with `/pkg`, then check `/recall-status`. By default the four local stores under `~/agent-memory` stay offline. In [repository mode](docs/agent-memory.md#repository-mode), `AGENT_MEMORY_REPO` selects a single private clone instead. `recall` searches shared knowledge and all devices. Validated changes **automatically push to this device’s branch**, never to `main`. Review the publishing settings before enabling it.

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

### `btw` · off by default

Turn on **`/pkg` → `btw` → Space**. Open **`/btw`** while the main agent works. Choose a smaller model on first use, edit the prefilled question and press **Enter**. The right-hand popup streams the answer without interrupting or steering the main agent. Opening the popup alone makes no model request.

| Command | Action |
| --- | --- |
| `/btw` | Open or resume the side conversation, including an unsent draft. |
| `/btw-new` | Discard that conversation and its attachments and start fresh with the current session. |
| `/btw-model` | Choose from Pi’s scoped models, or available models if unscoped. A provider change clears previous answers but keeps the unsent draft. |
| `/btw-thinking` | Choose a thinking level supported by the BTW model. This does not change Pi’s main model or thinking level. |

- **Scroll and copy:** Page Up/Down or the fullscreen mouse wheel scrolls the conversation. Drag to select in fullscreen, or use **F2**, arrows and **Space** to set a new selection anchor. Fullscreen drags follow Pi’s `fullscreenCopyOnSelect` setting (on by default). **⌘C** (when forwarded by your terminal), **Ctrl+X** or **Copy** copies the selection, or the last answer if nothing is selected. Scrolling up pauses auto-follow.
- **Text:** Paste normally with your terminal’s paste shortcut (**⌘V** on macOS). Pi folds large pastes in the editor and expands them on send.
- **Files and screenshots:** Pi’s image shortcut (normally **Ctrl+V**) inserts copied Finder files as their original paths, one per line. A raw screenshot gets a private temporary PNG path. Edit or delete these paths like any other text. Only images explicitly pasted this way and still present on **Enter** are attached (up to four, subject to the model’s limits). Images need an image-capable model and are not resent on follow-ups. BTW removes its temporary files after a successful send or draft reset, never the originals.
- **Paths pasted as plain text** don’t upload files. BTW can read referenced text files inside the project under the same restrictions as other file lookups.
- **Esc** leaves selection, cancels the BTW request or closes the popup. Closing keeps the conversation in memory. Branch navigation, session changes, reload and disabling BTW clear it. No side chat is appended to Pi’s transcript.

Model and thinking choices are saved in `~/.pi/agent/pi-pkg/btw.json` (relative to your Pi agent directory). To customize the first question, add `defaultMessage` to this object, keeping any existing `model` and `thinking` fields. Set it to `""` to start blank. Example:

```json
{
  "defaultMessage": "What is the main agent doing? Is it on track, and do I need to step in?"
}
```

**Privacy and usage:** Enter sends the question and attachments, recent side dialogue, current focused plan if available, and up to roughly 50k tokens of recent visible activity (including tool arguments and result excerpts) to the **selected BTW provider**. Smaller windows use less. The snapshot refreshes for each question; it excludes hidden reasoning and main-session images. Requests and search continuations consume separate provider usage. Check the provider before sending: even with filtering, visible history, files and memory may contain sensitive data.

In a trusted project with Pi’s built-in `read` active, BTW can search and read project text files. This uses an existing `rg` in Pi’s bin directory or on `PATH`, honors ignore files and skips hidden paths, symlinks, common credential filenames and files over 1 MiB. With `agent-memory`, `recall` and `memory_view` active, it can also look up local and already-fetched notes without marking them seen by the main agent. BTW has no shell, write, plan modification or arbitrary extension tools. Its own reads do not run Pi’s main tool hooks.

### `auto-name` · off by default

Enable **`/pkg` → `auto-name` → Space**. The first prompt in a new interactive session starts one background request for a name such as **📋 Fix popup copy**. The name appears in Pi’s footer and session selector. `/name` always wins, even if the request is still running. Existing conversations aren’t renamed. Pi skips naming if a template or extension rewrites the first input, or if it contains CLI `@file` attachments.

Use **`/auto-name-model`** to choose a small model from Pi’s scoped or available models, or return to the current session model (the default). The choice is independent of BTW and the main conversation and is saved in `~/.pi/agent/pi-pkg/auto-name.json`. An unavailable selection won’t silently switch providers.

**Privacy and cost:** The selected provider receives up to 1,200 characters of the first interactive input, with best-effort secret filtering. No images, conversation history, tools or project instructions are included. This separate request uses the lowest supported thinking level and may incur a charge. Pi records the name and usage, not a chat turn. Names are visible outside the conversation, including in the terminal title.

**Herdr:** In a single-pane tab, `auto-name` replaces the default number with the Pi session name. This also works on resume and follows `/name` without an extra model call. The module leaves split tabs and custom labels alone. On clear, disable or normal exit it restores the current position number only if the tab still has the label it set.

The `$session_name` pane token remains available for the sidebar, even in split or custom-named tabs. If your layout shows both `tab` and `$session_name`, the name may appear twice. To show the Pi title just once, use this Pi-specific sidebar layout:

```toml
[ui.sidebar.agents.rows_by_agent]
pi = [
  ["state_icon", "workspace", "agent"],
  ["$session_name"],
]
```

The module doesn’t edit Herdr settings or change agent status. If Herdr isn’t running, Pi naming still works.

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
