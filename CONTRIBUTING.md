# Contributing

Use Node.js 22.24 or later in the 22.x release line and npm. The build generates `media/activity-data.js` from `src/activity.ts` and bundles
the TOML parser, sql.js with its local WebAssembly binary,
and selected icon assets. JavaScript bundles are minified, with legal comments and
third-party license notices preserved. No native SQLite compiler or external
collector is needed.

```sh
npm ci --ignore-scripts --no-fund
npm run lint
npm test
npm run test:ui
npm run test:editor
npm run package -- --out agent-usage-meter.vsix
node scripts/verify-vsix.cjs agent-usage-meter.vsix
```

Packaging uses an allowlist of runtime files and public assets. Update it together
with the package verification script when adding runtime assets.

Install the built package in VS Code with **Extensions: Install from VSIX**, or:

```sh
code --install-extension ./agent-usage-meter.vsix
```

Add `--force` when replacing an installed build with the same version, then run
**Developer: Reload Window**. Use an isolated profile for integration testing as
described below. The Marketplace installation is the normal end-user path.

Browser tests use an installed Chrome or Chromium executable. Set
`CHROME_BIN` when it is not in a standard location. Tests use synthetic events
and localhost endpoints; no agent account, model request or live usage data is
required. Do not use real sessions or credentials as fixtures.

Browser tests also generate dashboard screenshots from synthetic activity in the system
temporary directory. Set `AGENT_USAGE_METER_SCREENSHOT` to a PNG path to choose the
output; dark, light and overview variants use the same fictional scene.

The editor test needs an installed VS Code executable. Set `VSCODE_EXECUTABLE`
when it is not named `code`. On Linux, use `xvfb-run -a npm run test:editor`
when no desktop display is available. Set `AGENT_USAGE_METER_TEST_EXTENSION` to an extracted VSIX
extension directory to test the package. It uses a disposable profile and
synthetic agent configuration, assistant settings and in-memory SecretStorage. It never edits your normal
editor profile or actual agent configuration. A synthetic file writer verifies the
assistant adapter without contacting a model provider.

For editor debugging, open this repository in VS Code and press **F5**. Run
**Agent Usage Meter: Open Dashboard** in the Extension Development Host.

Keep provider decoding under `src/adapters`, separate from collection transport.
`ProviderCollection` coordinates collectors through `CollectionIntegration`; keep
start admission, configuration conflict checks and independent shutdown there.
Provider settings, transport ownership and target consent stay with their own
implementations. Cursor desktop hooks use the documented camelCase schema and a
separate authenticated receiver. Keep tool completions separate from token
measurements, and keep Cursor and Codex target consent independent. Add synthetic
regression tests for payload changes, missing measurements and unsupported
events. Hook edits must not grant trust: revoke approvals for changed hook slots
and preserve unrelated approvals. Cover partial-write failures and concurrent
configuration edits. Receiver changes need authentication, origin, bounds and shutdown tests.
Never retain raw telemetry payloads or enable external analytics in tests.

History tests use temporary databases to check persistence, expiry, writer isolation,
metadata redaction and safe export. Keep all locale catalogues and native manifest
translations complete, and preserve placeholder arguments when updating wording.

Pull requests build the VSIX, run functional and browser checks against the
compiled code, and test the same package in the declared minimum and stable VS Code
releases. No agent account or publishing credentials are needed for these checks.

## Static checks and commit hooks

`npm run lint` applies ESLint's recommended JavaScript rules to the maintained
dashboard script, build scripts, tests and lint configuration, with no warnings
allowed. Generated bundles are not linted. `npm run check` runs strict TypeScript
checking, including unused declarations and unchecked indexed access. TypeScript
source uses compiler checks. Before adding typescript-eslint, check its
[supported versions](https://typescript-eslint.io/users/dependency-versions/)
against the project's TypeScript version.

To opt into the repository's pre-commit hook:

```sh
git config --local core.hooksPath .githooks
```

The hook runs lint and type checks against the working tree. It does not modify
or stage files. If you already manage Git hooks, add `npm run lint` and
`npm run check` to your existing workflow instead. Hook installation is optional;
CI enforces linting and repeats the functional, browser, package and editor checks.
CodeQL runs separately. `npm test` compiles before running the synthetic behavior
tests; browser and editor tests remain separate commands.

## Dependency checks

Run `npm outdated` and `npm audit --include=dev` when reviewing dependencies.
Keep `@types/vscode` aligned with `engines.vscode` so new APIs cannot silently
raise the minimum editor version. Keep Node types aligned with the supported
build runtime. Dependabot allows patch updates for VS Code types and updates within
the current major version for Node types. Review broader type updates together
with the supported editor or runtime version. Update the package manifest and
lockfile together.

For release setup and publishing, see [Releasing](.github/RELEASING.md).
