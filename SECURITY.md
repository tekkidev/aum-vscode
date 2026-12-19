# Security

Report suspected vulnerabilities privately using
[GitHub's reporting form](https://github.com/tekkidev/aum-vscode/security/advisories/new).
Include the extension and VS Code versions, affected integration, reproduction
steps and potential impact.
Use synthetic data; omit credentials, private configuration and usage databases.
Please do not report vulnerabilities through public issues.

Agent Usage Meter is an observation dashboard, not a filesystem security boundary or
complete audit trail. Use operating-system permissions and agent sandboxing to
restrict sensitive-file access.

The receivers listen only on `127.0.0.1`, use separate bearer credentials and reject
browser-origin requests. Idle connections and incomplete requests have bounded
timeouts so unauthenticated clients cannot hold connection slots indefinitely.
Keep their credentials and agent user configurations private. Other processes running as your operating-system account may have
access to local credentials; loopback authentication does not isolate hostile
software running under that same account.

The Claude Code adapter accepts bounded OTLP/HTTP JSON logs and retains only
allowlisted tool, request, decision, compaction and token metadata, including numeric
byte counts and provider-reported cost estimates. Account, machine, prompt,
response, argument and content attributes are discarded. Setup disables content
capture, remote usage analytics, error reports and feedback, and routes logs to
its own authenticated receiver. Managed or project settings and the launch
environment can override user settings; the extension does not bypass policy.

Cursor setup preserves existing hooks in the selected `hooks.json`. Its helper
sends allowlisted metadata to a separate authenticated loopback receiver. Prompts,
tool output, transcripts and identities are discarded. Target paths and domains
require Cursor-specific opt-in. Hooks do not change tool results or permissions.
Input size and delivery time are bounded, and oversized or undeliverable events
are skipped. Restoring previous settings removes Agent Usage Meter's hooks.

Codex accepts authenticated OTLP/HTTP JSON logs and compaction metrics. Only
compaction sums are decoded from metrics. Cumulative counters establish a baseline
on start or resume so earlier activity is not added as new observations.

The assistant adapter follows only its explicitly configured regular JSONL file,
with a 16 MiB read limit and a 65,536-character record limit. It discards payloads,
arbitrary attributes, span events and raw identifiers from dashboard state. The producer's
source file remains on disk and can contain additional metadata; keep extension
storage private. Setup disables content capture and identity capture where the
editor exposes that setting. Organization-managed settings may take precedence.
Stop pauses reading, while Restore and an editor reload stop the previous exporter.
On Windows, verify the storage ACL; POSIX mode bits do not establish Windows permissions.

History is memory-only by default. Optional SQLite history is stored separately
for each workspace on the local UI host, without encryption or Settings Sync.
The selected retention period, event limit and 32 MiB database limit bound it.
Expiry is checked while the extension runs and when history is reopened.
Database operations run in a worker; records are revalidated against a metadata
allowlist on loading and export. Symlinked database files are rejected, writes use
private temporary files, and an exclusive lock prevents competing window writers.
An unsupported schema is left intact rather than silently migrated or replaced.

Clear history requires confirmation and removes retained events and spans from
memory and SQLite. It does not delete exported copies or the agent's source files.
Exports use a local Save dialog and private file permissions. New files are
created exclusively. Confirmed replacements use a private temporary file and
check for destination changes before replacing the old file. Symlinked export
destinations are rejected. CSV escapes formula-like cells. Full target paths can contain personal or project
information, and domains can identify internal services. Keep exports private.

Automatic setup validates configuration, saves an encrypted backup in VS Code
SecretStorage and uses private temporary files for replacement. Update and restore
preserve unrelated edits and refuse changes to managed exporters, credentials,
privacy controls or hooks. The extension never grants Codex hook approval.
Removing or changing a hook clears approvals for removed or changed slots;
unchanged slots keep theirs. Backups may contain pre-existing credentials;
restore before removing the extension or its profile. The coding-agent configuration files must be
regular UTF-8 files no larger than 64 KiB. Symlinked files and inline parent tables
for managed settings require manual configuration. The editor assistant tab uses the editor
settings API, preserves previous user overrides and refuses conflicting environment,
workspace or policy settings. It never enables global editor telemetry.

The optional hook processes the agent's hook payload in memory and forwards only
allowlisted metadata to the authenticated localhost receiver. Raw arguments and tool
responses are discarded. It does not read target files or contact reported URLs.
It observes supported explicit target arguments and patch headers.
Its command contains fixed helper paths, never interpolated tool arguments. It
reads only a regular, non-symlinked configuration file of at most 4 KiB, accepts
at most 256 KiB of standard input and uses a 500 ms HTTP deadline to loopback.
Codex also limits the installed hook to two seconds. Review and trust the hook
before enabling it; keep its script, configuration and storage private and writable
only by trusted users. It does not require administrator privileges.
File paths and URL domains are separate opt-ins. With path collection enabled,
full target paths are retained, including sensitive targets and locations outside
the session directory. Warnings classify targets without masking their paths.
Collection validates paths without accessing their targets. You can explicitly
copy a retained path or reveal its target in your system file manager.
Path fields are limited to 512 characters. Malformed or oversized paths are
omitted without losing the observation or its warning. Earlier relative-name
consent does not enable full-path collection until setup is reviewed and applied.
URL paths, queries and credentials are not retained.
Domain names can identify internal services. The hook fails open when collection
is unavailable and does not approve, deny or modify tools.
Do not rely on its warnings to enforce a security policy.
