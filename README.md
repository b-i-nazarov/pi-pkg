# pi-pkg

One [Pi](https://pi.dev) extension, independently switchable modules. Open `/pkg` to see what each module does and change it without restarting Pi.

```text
pi-pkg  1/2 enabled

› [on]  openai-web-search
        Let GPT search the live web through OpenAI or Codex when needed.
  [off] agent-memory
        Share local Git memory, recall, warnings and plans across Pi sessions.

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

Share versioned Markdown notes, facts, a journal and project plans across local Pi sessions. Turn it on with `/pkg`, then check `/recall-status`. The module creates four dedicated Git repositories under `~/agent-memory`, guards writes and requires `recall` or an explicit skip before other Pi tools on each user request. It never pushes the stores.

**Before enabling:** recall sends candidate summaries and part of the current prompt to the session model in an additional call. QMD provides optional on-device vector search; keyword search works without it. Read the [setup, tool examples and privacy notes](docs/agent-memory.md) before using it with sensitive data.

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
