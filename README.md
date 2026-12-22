# Agent Usage Meter

[![Install from Visual Studio Marketplace](https://img.shields.io/badge/VS%20Marketplace-Install-ed8a29?style=flat)](https://marketplace.visualstudio.com/items?itemName=vadikus.agent-usage-meter)
[![Open VSX Version](https://img.shields.io/open-vsx/v/vadikus/agent-usage-meter?color=ac45e7&label=Open%20VSX)](https://open-vsx.org/extension/vadikus/agent-usage-meter)
[![CI](https://img.shields.io/github/actions/workflow/status/tekkidev/aum-vscode/verify.yaml?branch=main&label=CI&style=flat)](https://github.com/tekkidev/aum-vscode/actions/workflows/verify.yaml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/tekkidev/aum-vscode/codeql.yaml?branch=main&label=CodeQL&style=flat)](https://github.com/tekkidev/aum-vscode/actions/workflows/codeql.yaml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue?style=flat&label=License)](https://github.com/tekkidev/aum-vscode/blob/main/LICENSE)

Agent Usage Meter brings activity from OpenAI Codex, GitHub Copilot, Claude Code
and Cursor into one dashboard. See which tools they use, compare reported token usage
and latency, or follow activity from a single session.

![Agent Usage Meter dashboard with activity chart and tool usage](https://raw.githubusercontent.com/tekkidev/aum-vscode/main/media/screenshots/dashboard.png)

## Features

- Compare providers, tools and models, and filter by source or session.
- Rank model usage by measured tokens or response counts.
- Chart tool calls and input/output tokens, with per-minute maxima and recent values.
- Compare cache trends, request sizes, first-token timing, reasoning-token counts
  and reported cost estimates.
- Inspect reported API requests, compactions, approval decisions and session traces.
- Optionally observe explicit Codex and Cursor file targets and URL domains.
- See retained usage and activity outcomes in the editor status bar, with a choice
  of tokens or reported cost.
- Compare sessions, inspect collection freshness and filter activity by outcome.
- Keep local SQLite history and export JSON, CSV or SQLite.

## Quick start

Requires desktop VS Code 1.100 or later, or Cursor with compatible VS Code APIs,
and a supported coding-agent integration.
Cursor monitoring and the optional Codex target hook also need Node.js 20+ on your PATH.

1. Install **Agent Usage Meter** from the
   [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=vadikus.agent-usage-meter),
   then open a trusted workspace.
2. Open the Command Palette (**Ctrl+Shift+P** on Windows/Linux or **Cmd+Shift+P**
   on macOS), run **Agent Usage Meter: Open Dashboard** and open **Agent setup**.
3. Choose your integration, review its settings and select **Apply and start**.
4. Restart the agent client after setup. In VS Code, run **Developer: Reload Window**.
   If you use a CLI, close and reopen it.

Or install from the terminal:

```sh
code --install-extension vadikus.agent-usage-meter
```

You can collect from several integrations at once. Use **Source** to choose what
the dashboard shows. Collection runs on the local VS Code UI host and starts with
new activity. It does not backfill earlier sessions.

**Stop collection** pauses the receiver or reader without undoing agent settings.
To put the previous settings back, choose **Restore previous settings** and restart
the affected client. Do this before uninstalling.

For Codex file and domain observations, enable the optional hook in **Agent setup**.
Choose which details you want to keep, then review and trust the hook in [Codex's `/hooks` interface](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks).

For Cursor, choose **Cursor** in **Agent setup** and apply its user-level hooks.
Start a new Cursor chat. Tool calls, timing, sessions and compaction triggers are
collected locally. These hooks do not provide billed tokens or cost measurements.
Agent Usage Meter can receive their events while running in VS Code or Cursor. See the
[Cursor setup guide](https://aum.vadim.dev/integrations/cursor/) for details.

In **Cursor**, open Extensions and search for `vadikus.agent-usage-meter` in its
Open VSX catalog. Or download the VSIX from
[Open VSX](https://open-vsx.org/extension/vadikus/agent-usage-meter) and run
**Extensions: Install from VSIX** in Cursor. Then follow Agent setup above. See
[editor compatibility](https://aum.vadim.dev/getting-started/#editor-compatibility)
for other editors listed by Open VSX.

## History and privacy

By default, activity stays in memory for up to 24 hours or 5,000 events. If you want
to keep it between VS Code sessions, turn on local SQLite history in **Settings**.
You can also adjust display and export preferences there.

SQLite history is not encrypted or included in Settings Sync. Exports can contain
full file paths, including sensitive targets, and domains you chose to keep.
Check exports before sharing.

The extension keeps selected metadata. **Prompts, responses and file contents are
not retained.** File paths and domains are off by default. If a measurement is
missing, the dashboard leaves it unknown. Target observations cover supported tool
inputs and cannot provide a complete file-access audit.

The extension adds no external analytics. Its dashboard assets and storage are
local. Images in this README load from Shields.io and GitHub. Each agent provider
has its own data policies.

The dashboard supports multiple languages. Some detailed diagnostics are in English.

## Documentation and support

The [documentation](https://aum.vadim.dev/) covers setup, commands and supported
measurements. For a bug or feature idea, [open an issue](https://github.com/tekkidev/aum-vscode/issues/new/choose)
and fill in the form. Report suspected vulnerabilities privately by following the
[security policy](https://github.com/tekkidev/aum-vscode/blob/main/SECURITY.md).

If you're building from source, [Contributing](https://github.com/tekkidev/aum-vscode/blob/main/CONTRIBUTING.md)
explains the build and local VSIX installation.
[Third-party notices](https://github.com/tekkidev/aum-vscode/blob/main/ThirdPartyNotices.md)
cover bundled dependencies and artwork.

Visual Studio Code and VS Code are trademarks of Microsoft Corporation.
Open VSX is a trademark of Eclipse Foundation AISBL. Other product names and
trademarks belong to their respective owners. This independent project is not
affiliated with or endorsed by the providers of the products or registries named
here.

Provided as is, without warranty. See the [MIT License](https://github.com/tekkidev/aum-vscode/blob/main/LICENSE) for the full terms.

Copyright (c) 2026 Vadim Bakhrenkov.
