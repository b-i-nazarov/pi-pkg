# Changelog

## [Unreleased]

- Add opt-in `auto-name` for short, emoji-first Pi session names. Choose a small model with `/auto-name-model` and show the name in Herdr’s numbered single-pane tabs and `$session_name` sidebar token.
- Add opt-in `btw`: a right-side chat with its own model and thinking level, recent session and plan context, read-only search, text selection and Pi-style paste with editable file and screenshot paths.
- Add opt-in repository storage to `agent-memory`: recall shared and per-device memory, publish guarded writes to the current device’s branch, and retry offline commits without merging into `main`.
- Add opt-in `partial-compaction` for OpenAI and Codex. Set the trigger, token threshold, growth between compactions, recent window and last-call retention.
- Give partial compaction five minutes by default (`timeoutMs`), show elapsed time in the footer and record timing and failure diagnostics in the session.

## [0.2.0]

- Add opt-in `agent-memory`: guarded, versioned Markdown stores, hybrid recall, tag warnings, journal views, shared plans and `/recall-status`. See [setup and privacy](docs/agent-memory.md).

## [0.1.1]

- Fix `The 'web_search' tool is not available for this request` after `/reload` or enabling search mid-conversation. Pi reconnects before the next eligible Codex request, keeping the conversation intact.

## [0.1.0]

- Manage modules with `/pkg`. Space toggles the selected module and saves the choice across sessions and package updates.
- Let supported GPT models use OpenAI's hosted live web search directly in Pi. Enabled by default.
