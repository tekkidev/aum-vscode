# Changelog

## 0.1.7

### Added

- Optional status bar display on startup and a compact icon-and-name mode.
- Thai, Malay and Indonesian translations.

### Changed

- Improved dashboard and status popup presentation.

### Fixed

- Release saved-history locks when collection stops and restore history when resuming.

## 0.1.6

### Added

- Expanded status bar popup with provider measurements and activity outcomes.
- Switch between tokens and reported cost estimates in the status bar.
- Model usage bars for measured tokens or response counts.

### Changed

- Clearer agent setup, hook installation and target-data privacy guidance.
- Improved receiver labels, info text and outcome filters.

### Fixed

- Show the event-limit range and identify invalid values before applying settings.

## 0.1.5

### Added

- Live usage summary in the editor status bar.
- Session comparisons, collection freshness and outcome filters.

### Changed

- Clearer setup guidance for GitHub Copilot and Claude Code.

### Fixed

- Preserve unrelated agent configuration edits when updating or restoring setup.
- Prevent imprecise token totals for exceptionally large activity histories.

## 0.1.4

### Added

- Local Cursor agent monitoring through hooks, with optional target observations.
- Configurable row limits for dashboard activity tables.
- Request-token details in recent observations and Copilot traces.

### Changed

- Settings are grouped into General, Limits and Monitoring.
- The selected activity time window is remembered between dashboard visits.

### Fixed

- Prevent oversized dashboard icons during startup.

## 0.1.3

### Changed

- Improved dashboard tables with file-path copying and file-manager access.
- URL domains now show session groups and last-seen times.
- Monitoring status shows active local receiver addresses.

### Fixed

- Unrelated Codex configuration edits no longer block collection.

## 0.1.2

### Added

- Reported Copilot time to first token and reasoning-token counts, with measurement
  coverage, model breakdowns and history/export support.
- Cache-read trends by provider and compaction outcome summaries, including
  reported Copilot summarization results. Compaction reports now display reported
  Claude compaction durations.
- Escape closes Settings, Agent setup and About. Unsaved edits still prompt for
  confirmation.

### Changed

- Usage diagnostics and Response details use separate three-column blocks, with
  latency comparison bars. Tool-share rings show up to ten groups.
- Target help links directly to the path and domain options in Agent setup.
- Opt-in Codex target paths identify files and directories across projects and
  drives. Sensitive targets show warnings alongside their paths. Existing users
  must review target settings to enable full paths.

### Fixed

- Hardened configuration, history and assistant-export reads against file replacement
  races.
- Global Start skips stale selections for integrations whose setup is no longer
  applied, without interrupting configured integrations.

## 0.1.1

Initial release.

### Added

- Local activity monitoring for OpenAI Codex, GitHub Copilot and Claude Code,
  with reversible setup and independent collection controls.
- Tool calls, reported tokens, latency, API requests, approvals and session traces,
  with provider filters and activity charts.
- Cache coverage, request-input trends, tool byte counts, latency percentiles,
  compaction reports and provider-reported cost estimates.
- Optional Codex target observations with sensitive-path warnings and opt-in
  relative names and URL domains.
- Optional local SQLite history, JSON/CSV/SQLite export, and dashboard settings
  with 16 interface languages.
