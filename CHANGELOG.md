# Changelog

## [0.1.0] - 2026-12-25

- Initial release: standalone Pi memory package inspired by claude-mem.
- Automatic capture of prompts, assistant outcomes and tool activity into structured observations.
- Local SQLite + FTS5 storage with heuristic compression and optional model summarization.
- Progressive-disclosure recall tools: `mem_search`, `mem_timeline`, `mem_get_observations`, `mem_save`, `mem_context`.
- Session context injection, `/mem` commands, `pi-mem` CLI and optional localhost viewer.
- Privacy controls: `<private>` stripping, secret redaction, project/tool exclusions.
