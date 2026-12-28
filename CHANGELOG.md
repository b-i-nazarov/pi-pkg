# Changelog

## [Unreleased]

- Let `agent-memory` recall references from an opt-in, read-only Git mirror (`AGENT_MEMORY_MIRROR`). No automatic fetch, import or publication.
- Add opt-in `partial-compaction` for OpenAI and Codex. Set the trigger, token threshold, growth between compactions, recent window and last-call retention.
- Give partial compaction five minutes by default (`timeoutMs`), show elapsed time in the footer and record timing and failure diagnostics in the session.

## [0.2.0]

- Add opt-in `agent-memory`: guarded, versioned Markdown stores, hybrid recall, tag warnings, journal views, shared plans and `/recall-status`. See [setup and privacy](docs/agent-memory.md).

## [0.1.1]

- Fix `The 'web_search' tool is not available for this request` after `/reload` or enabling search mid-conversation. Pi reconnects before the next eligible Codex request, keeping the conversation intact.

## [0.1.0]

- Manage modules with `/pkg`. Space toggles the selected module and saves the choice across sessions and package updates.
- Let supported GPT models use OpenAI's hosted live web search directly in Pi. Enabled by default.
