# Changelog

## [0.1.1]

- Fix `The 'web_search' tool is not available for this request` after `/reload` or enabling search mid-conversation. Pi reconnects before the next eligible Codex request, keeping the conversation intact.

## [0.1.0]

- Manage modules with `/pkg`. Space toggles the selected module and saves the choice across sessions and package updates.
- Let supported GPT models use OpenAI's hosted live web search directly in Pi. Enabled by default.
