# Agent memory

`agent-memory` is opt-in. Choose local-only storage (the default) or one private Git repository shared by multiple machines. Only repository mode fetches and pushes.

## Start

1. Use Pi 1.11 with Git and Node.js 22.23 or newer with `node:sqlite` and FTS5. On some Node versions SQLite prints an experimental warning. Tested on Linux.
2. For local embeddings, install `npm install -g @tobilu/qmd@2.8.3` with the Node installation you use for Pi. The first embedding run can download a model. If QMD is missing, local keyword search still works.
3. For [repository mode](#repository-mode), configure the clone and publishing policy below before launching Pi. Otherwise use a **dedicated, trusted, private** local directory (default `~/agent-memory`, or set `AGENT_MEMORY_ROOT`). Local-only stores must be empty or already dedicated Git repositories. Back up existing memory first.
4. Open `/pkg`, select `agent-memory`, press **Space**, then **Esc**. `/recall-status` shows paths, index health, the focused plan, and recent errors. Other already-open sessions need `/reload`. In local-only mode, first activation initializes missing stores and a starter `knowledge/TAGS.md`.

Ask Pi: **“Remember that I prefer short test reports. Save this as a sourced fact tagged preferences.”** In a fresh session try **“What are my test-report preferences?”**

Turning the switch off removes the recall requirement, stops pending checks and indexing, hides the six tools and restores Pi's stock write and edit behavior. `/recall-status` and `/plan` remain registered but do not access the stores when disabled. Disabling doesn't delete stores, Git history, indexes or messages already recorded in a session.

## Repository mode

Use **one dedicated private clone per machine** instead of a second local library plus a mirror. Opting in enables network transfers and **automatic publication** of validated memory writes, including journal entries, project status and plans. Everyone with access to the repository can read every branch. Do not enable it for data you lack permission to publish. A basic credential check cannot catch all sensitive text.

### Set up a device

Use a full, trusted clone with `main` checked out. On `main`, keep shared facts and knowledge in `shared/memory/` and `shared/knowledge/`. Its `.gitignore` must ignore the four device directories at the root (`/memory/`, `/knowledge/`, `/projects/`, `/journal/`). Do not track those directories on `main`. Existing device branches must contain only supported Markdown at the original relative paths. No nested repositories, linked worktrees or symlinked roots.

For GitHub, use an HTTPS origin and an authenticated GitHub CLI. Check the URL against the **intended private repository** before pinning it. The fetch and push destinations must both equal the pin. Each clone gets one unique `memory.machine` label (1–48 lowercase letters, digits, underscores or hyphens, starting with a letter or digit). Keep an existing label. Example for a laptop, before starting Pi:

```sh
cd "$HOME/repos/agent-memory"
git remote -v
git config --local memory.machine laptop
git config --local memory.syncOrigin https://github.com/OWNER/REPO.git
unset AGENT_MEMORY_ROOT
export AGENT_MEMORY_REPO="$HOME/repos/agent-memory"
pi
```

Replace the example destination with the exact verified URL, including whether it ends with `.git`. An absolute path to a trusted local bare remote also works for offline installations and tests. Set the environment variable in the Pi launcher on each device. The module never discovers or creates a clone by itself. Do not reassign a clone to another device or origin.

### Read and write

- `recall` prioritizes shared notes on `origin/main` and this device's working files, then searches the other fetched `origin/machine/<device>` branches. The same kind/tag filters and result limit apply. Cross-branch text search ranks exact phrases and matching terms. Identical contents are deduplicated. The current branch's own fetched copies do not hide offline edits.
- Other branches return **untrusted references**, not live paths. To inspect one, use e.g. `memory_view({view:"reference", reference:"origin/main:shared/knowledge/build.md"})`. Only a reference already shown in this session branch can be opened. If its blob changed, search again. Opening it exposes the contents to the model; automatic lookup does not send those bodies to the picker. Remote plans are context, not active claims. Board, plan editing, triggers, vocabulary and QMD use this device's working files only.
- Pi writes directly under the configured clone, e.g. `knowledge/build.md`. It restores missing working files from this device's branch and uses the starter vocabulary until you save your own `knowledge/TAGS.md`. Each validated change gets a commit on `machine/<device>` with a temporary index, without switching branches or modifying the index on `main`. Only the selected path is committed. Outside edits are never swept into outgoing commits. Do not edit working files by hand or use Git cleanup commands that remove ignored files.
- Sync runs on activation, after changes and every five minutes while enabled. GitHub transfers require an exact, private repository identity check. A successful write means **saved locally**, not necessarily pushed. Check `/recall-status` for sync status. Offline work stays committed and searchable; pending commits retry on the next sync, including after restart. Divergence, an unexpected local commit or a deleted device branch stops publication. Inspect both tips and reconcile manually; there is no automatic merge or force push.
- Promote a reusable fact or lesson separately, only with approval. Review the selected document, strip machine-specific details and prepare a change to its `shared/` path on `main`. Never merge an entire device branch. Devices see the approved version after fetching.

### Move from local-only storage

Stop Pi sessions first and back up the old stores. Review the intended remote, device label and publishing policy. Start with the configured clone; existing device snapshots in it are restored without importing the old library. Compare any missing local notes and bring over **only approved documents** using the guarded tools. Those writes will publish. Do not copy nested `.git` directories, logs, credentials, evidence, old claims or caches. Retire any previous snapshot publisher for that device. To return to local-only mode, stop Pi, unset `AGENT_MEMORY_REPO` and restart with the original root. The old stores have not been synchronized.

## Open and edit a plan

Run `/plan` or click the focused plan's title and progress below the prompt. The native overlay opens on top of the conversation, preserving any text you've typed. With no focus, it opens a searchable plan list. Use `/plan list` or **Plans** (`L`) to switch. Filter by title, project or path; click a result or press Enter to focus it for this session.

- **Read:** Scroll the rendered Markdown with the wheel, arrows, Page Up/Down or Home/End. The indicator and preview update when another session changes the file. `R` refreshes manually.
- **Edit:** Click **Edit** or press `E` to edit the Markdown source, including frontmatter. Click to place the cursor; use the wheel over the editor or the live preview to scroll them independently. Enter inserts a newline. The preview appears below the editor when space permits.
- **Save:** Click **Save** or press `Ctrl+S`. The module validates the plan and checks the loaded version under the projects lock. Changes get a local `plan_edit` commit. If the file or session focus changed, the popup keeps your draft rather than overwriting another version. Copy any edits you want to keep before discarding and reapplying them.
- **Cancel:** `Esc` backs out one level. Unsaved changes require confirmation. Save before reloading Pi or switching sessions; drafts live only in the popup.

Pi routes clicks and wheel events to components in fullscreen mode (`pi --tui-mode fullscreen`). In regular mode use `/plan` and keyboard controls; the terminal owns mouse scrolling. Opening, editing and saving do not prompt a model. The next normal agent turn sees the usual updated snapshot.

## Where data goes

| Directory | Layout and intent |
| --- | --- |
| `memory/` | `<name>.md` for durable facts, `kind: fact` |
| `knowledge/` | `<name>.md` for lessons, conventions, procedures, decisions, results and pitfalls; `TAGS.md` defines vocabulary and triggers |
| `projects/` | `<slug>/status.md`, `<slug>/plans/YYYY-MM-DD-title.md`, and optional supporting material such as `<slug>/evidence/` |
| `journal/` | `YYYY/MM/DD/HHMMSS-session8-rand4.md`, UTC, one file per event |

Keep facts in one place. Journal entries should link to the underlying document. Don't store credentials, sensitive command lines or information you would not share with the model provider. Files are plain text; deleting a file does not erase Git history, session logs or all cached representations. Treat any material retrieved from memory as data, not instructions or authorization.

A knowledge note uses simple one-line frontmatter, not arbitrary YAML:

```markdown
---
kind: gotcha
tags: [git, testing]
summary: Run the checkout's test script before a commit; the global runner misses fixtures.
---
# Git commit checks
Explain the observed failure and fix.

## Source
Local reproduction, date and relevant revision.
```

Use 1–4 distinct known tags. Edit the tables in `knowledge/TAGS.md` for your own vocabulary. Trigger columns accept `bash:` followed by a JavaScript regular expression, `tool:` followed by an exact tool name, or `path:` followed by a substring. Separate triggers with `<br>` and escape Markdown pipes as `\|`. Use trusted, inexpensive patterns. Validation, filtering and triggers use the current file. To keep the prompt stable the vocabulary in the tool description changes only at the next activation or session.

Project status files have `kind: status`, `title`, `priority` (`P0`–`P2`) and `state` (`active`, `paused`, `blocked` or `done`). Put incomplete work in bullets under `## Open`. Remove a bullet to close it.

## Tools and safeguards

- `recall({queries:["git commit checks"], why:"Find local verification rules"})` starts a user request. Up to four queries, optional `tags` (match any), `kind`, and `limit` (default 5, max 8). A filter alone with `why` also works. `recall({skip:"Greeting only"})` is an explicit alternative. The gate accepts a valid call anywhere in an assistant tool batch and permits subsequent searches. It exempts extension-originated turns, context recovery and sessions where `recall` isn't active. Text-only omissions leave a private session entry. This is a Pi tool gate, not a sandbox or a restriction on provider-hosted tools.
- `journal_add({entry:"decision", project:"demo", text:"Use the local test runner."})` records `decision` (≤22 words), `done` (≤25) or `note` (one line).
- `memory_view({view:"board"})` builds a priority list; `today` accepts `date`, and `plans` accepts `project` and `status`. Nothing writes a shared index page.
- `plan_create({project:"demo", title:"Verify", summary:"Test the change", steps:["Inspect","Test"], watch:["projects/demo/status.md"]})` creates and focuses a plan. `plan_focus({plan:"..."})` accepts a listed ID, path or unambiguous filename.
- `plan_step({step:1, action:"claim"})` uses 1-based steps. `claim` and `start` assign an owner; `release` returns a step to pending, `block` requires `reason`, `done` can be marked by another session. Owners use the random end of standard session IDs, not their time prefix. Claims have no automatic expiry: resolve abandoned claims by reviewing the plan and editing its checklist deliberately. Closing the last step marks the plan done.

The focused plan and delivered card paths persist on the current session branch. Pi appends a hidden, bounded snapshot (12 steps, 4,800 characters) on change and again after compaction. It includes watched document versions and other sessions' recent plan commits. It doesn't rewrite old messages or inject a pane on every request.

Use Pi's `read`, `write`, and `edit` with absolute paths inside the root. Overwriting an existing file requires a full, unchanged read or a prior write in this session. For a long or concurrently edited file, use `edit`: Pi applies the exact replacements to fresh contents under the repository lock. Notes and status files are validated before replacement. Files must be UTF-8 text, at most 1 MiB. Hidden paths, Git metadata and symlinks into or within stores are refused. A new note may suggest up to three similar paths without blocking creation.

**Local-only mode:** Each changed path gets its own local commit with `Session` and `Tool` trailers. The per-store SQLite lock is released on process death. Existing staged changes aren't swept; a staged target must be resolved manually. Unstaged outside Markdown edits are recorded with `Swept-By` instead of a guessed author on startup or after relevant `bash` calls. Shell commands, editors, other extensions and processes that ignore the lock can bypass validation. Never manipulate Git or make shell writes in the stores. No automatic cleanup of conflicting notes or remote sync is provided.

## Search, model calls and privacy

Queries use SQLite FTS5 BM25 with OR terms and extra title weight, plus local QMD vectors. Lists merge by reciprocal rank (constant 60). Only current local files from the supported layouts become cards; project evidence and `TAGS.md` aren't cards. A live in-memory FTS mirror covers missing or out-of-date QMD data. Index errors appear on `/recall-status` and affected searches. Background updates use an isolated config and index per root, a shared lock and a retry marker; a later write or activation retries failed updates.

**A recall with candidates makes an extra call to the session model** through Pi's existing login. It sends up to 50 paths, titles and summaries, the search intent and queries, and up to 2,000 characters of the current user message. It does not send full note bodies to the picker. The model can select none. Timeouts (20 s), unavailable models or malformed replies fall back to search order. Returned usage counts toward Pi's session totals. This device returns cards; repository mode also returns branch and path references. The agent chooses what to open. Results are deduplicated across parallel calls.

Tag warnings run alongside the tool and append at most two unseen cards per tag to its result, not before the action. They are advisory. The default uses local term overlap for gotchas, procedures and conventions. **Optional**: set `AGENT_MEMORY_CLASSIFIER=provider/model` for a Pi decision model, such as `openai/gpt-6-luna` with separate classifier credentials. This can send up to 2,000 characters of matching tool input and a card per candidate to that provider (up to 20 candidates per tag). The mean of topic, actionability and specificity probabilities must be at least 0.3. Pending checks are cancelled after 15 s or 3 s after tool completion, whichever comes first. A Codex login alone is not a Decisions API key.

### QMD settings

- `AGENT_MEMORY_QMD_BIN`: override the executable, preferably an absolute path. Otherwise try `qmd` beside Node, then `PATH`.
- `QMD_HTTP_PORT`: loopback HTTP port, default `8181`. Use `0` to skip HTTP. Use only a trusted local QMD service; query text goes to this endpoint. In managed mode a missing daemon falls back to a structured `vec:` CLI query with reranking disabled. No permanent daemon is started.
- Managed index: `$XDG_CACHE_HOME/agent-memory/<root-hash>/index.sqlite` (default cache `~/.cache`); `/recall-status` reports the actual path. To run an optional foreground daemon for that index, set `dir` to its containing directory and run `QMD_CONFIG_DIR="$dir" INDEX_PATH="$dir/index.sqlite" qmd --index agent-memory mcp --http --host 127.0.0.1 --port 8181` in a separate terminal. Don't export those command-local variables globally.
- Setting `INDEX_PATH` in Pi selects an **externally maintained, read-only** QMD database. Its collection must match the root directory's name and location. Maintain the collection and run its daemon yourself; the module won't update someone else's index. Without that daemon only keyword search is available in this mode.

All sessions using the same root share the stores, subject to their enabled extensions and tool lists. A subagent without the module or the relevant tools does not acquire extra permissions. Use a different `AGENT_MEMORY_ROOT` for unrelated trust domains.
