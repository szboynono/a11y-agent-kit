# Release notes

## Unreleased changes

These notes describe changes in the source tree since published 0.3.0.

- `a11y-agent-kit --version` prints the version. Every subcommand accepts `--help` (or `-h`) as its only argument and prints its usage with exit 0.
- When Chromium is missing or does not start, the last line of `init` now says to install or fix it first, with the install command, before starting the app and pasting the prompt.
- For a deployed site (a URL that is not localhost, loopback or a private network address), the `init` prompt asks the agent to check the site without submitting forms, signing in or taking actions with side effects, and the last line asks you to confirm that the site is reachable and that you are authorized to test it, instead of telling you to start your app. Local URLs keep the previous wording.
- `init --client claude|cursor|codex` (repeatable or comma-separated) limits the MCP entries to the chosen hosts. With `--write`, it adds the `a11y-agent-kit` entry to an existing settings file of a chosen host and keeps the file's other entries, indentation and permissions; a TOML file gets the table appended. A file that already has a different `a11y-agent-kit` entry in any TOML or JSON spelling, cannot be read as that format or is a symlink is left unchanged. `init --write` also no longer creates or changes settings through a symlinked `.cursor` or `.codex` directory; it prints the entry instead. Without `--client`, `--write` still only creates missing files.
- The `scan` terminal summary adds axe's one-line description under each candidate and prints an evidence file path only the first time that evidence ID appears.
- Evidence JSON is now written in compact form: each `ev-*.json` file and each saved `audit-*.json`, `audit-proposal-*.json` and `audit-review-*.json` document takes one line. On the W3C demo page used for testing, this made the JSON of one `scan` about a third smaller. View the files with `jq`, for example `jq . evidence/audit-*/ev-0001.json`. Each recorded SHA-256 and byte length covers the bytes actually written. Indented files written by 0.3.0 and earlier still read and verify unchanged.
- When `scan` creates `./a11y-audits/`, it also writes `a11y-audits/.gitignore` containing `*`, so git ignores the scan evidence, and says so on stderr. An `a11y-audits` directory that already exists, including one from 0.3.0, is left as it is, and the file is not written again if you change or delete it. With `--dir`, `scan` writes no `.gitignore` and prints a one-line reminder instead.
- No Chromium download is needed when Google Chrome or Microsoft Edge is installed. `scan`, `init`, `serve` (MCP) and the `audit` commands use the first installed of the Playwright Chromium build, Google Chrome and Microsoft Edge, and offer the Chromium download only when none is found. `--browser chromium|chrome|msedge` or `A11Y_AGENT_KIT_BROWSER` chooses one explicitly (the flag wins), with no fallback; a chosen browser that is not installed is reported by name (`scan` exits 2, `init` exits 1, and an MCP `a11y_audit_start` keeps the `AUDIT_SESSION_START_FAILED` code and names the browser in its message). An unknown name is a usage error. The collection's `versions` now include `browserName` next to `browser`, the `scan` summary and its HTML view show the browser, and a Chrome or Edge version that differs from the Chromium version Playwright pins gets a note that results may differ slightly. In our comparison on the W3C BAD demo page, Chrome 159 and the pinned Chromium 156 gave the same axe violations, incomplete results and accessibility tree. The legacy `analyze` and `verify` commands still use the Playwright Chromium build.
- Behavior change: running `a11y-agent-kit` with no arguments now prints a short plain usage on stderr that points to `--help`, instead of the JSON usage error on stdout. The exit status stays 1. Other usage errors still print JSON.

## 0.3.0

These notes describe the changes in 0.3.0 since 0.2.0. Change the pinned version in your commands and MCP settings to 0.3.0; `init` does not edit existing MCP configuration files. Existing commands keep their JSON output and exit codes, and the MCP tools and manifest fields are unchanged. Playwright stays at 1.64.1.

### Changes

- New `scan <url>` command: one command from a URL to automated axe results, without an agent. It checks the redirect chain (at most 5 hops, through the same navigation and DNS floors as an audit), creates a workspace under `./a11y-audits/<host>` (or `--dir`), runs the standard collection and prints a plain summary. The summary lists at most 20 candidates by severity, says that they are automated results rather than reviewed findings, and names the next step. `--json` prints the same JSON as `audit --summary`, and `--html` writes `evidence/a11y-scan-unreviewed.html`. If Chromium is missing, `scan` asks once in a terminal; otherwise it prints the install command, or downloads Chromium with `--install`. Exit codes: 0 completed, 2 run error, 64 usage.
- `audit-report` renders a raw collection (`kind: "audit"`) as an unreviewed automated scan. The page title, heading and banner say that no finding was reviewed and WCAG conformance was not assessed. It groups candidates by WCAG criterion and keeps axe violations apart from incomplete results. The collection's digest and source are checked first, and an expired or edited collection is not rendered. The output file name must contain `unreviewed` (default `REPORT.unreviewed-scan.html`). It is refused inside the scanned workspace outside `evidence/`, where it would expire the collection. `--bounded` and `--screenshots` stay limited to checkpoints, proposals and reviewed reports.
- `a11y-agent-kit --help` (also `-h` and `help`) prints a command overview and exits 0. Running it with no arguments still prints the JSON usage error and exits 1.
- package.json lists keywords and an author.

## 0.2.0

These notes describe the changes in 0.2.0 since 0.1.2.

### Upgrading from 0.1.2

The three legacy stdio tools (`a11y_analyze`, `a11y_verify` and `a11y_check_evidence`) now require an opt-in. In 0.2.0, plain `serve` lists the three `a11y_audit_*` audit tools plus `a11y_audit_review` and `a11y_audit_report`. If your workflow calls a legacy tool, change the pinned version in your MCP settings to 0.2.0 and put `--legacy-tools` immediately after `serve`, then restart the host. Version 0.1.2 accepts plain `serve` only, so update the pin before adding the flag. For SDK stdio, call `serve({ legacyTools: true })`. The SDK's `createServer()` factory still includes the legacy tools. Without the flag, a call to a legacy tool fails with an error that names `--legacy-tools` and the current audit tools. See the [migration from 0.1.2](../examples/byoa-audit.md#mcp-connection).

`init` does not edit existing MCP configuration files, so change the pinned version in `.mcp.json`, `.cursor/mcp.json` and `.codex/config.toml` yourself. Playwright stays at 1.64.1, so a Chromium installed for 0.1.2 keeps working.

### Changes

- Public stdio can run another audit on the same connection after a successful submission or explicit close. Each new audit gets its own run ID. Use the CLI that created a saved draft to recover it.
- With a reviewer explicitly configured at startup, the stdio client can submit review decisions after receiving a successful submission reply. The client can then read bounded HTML pages for the exact review revision returned on that connection. Closing or replacing the run ends access to its pages. See [review and report setup](../examples/byoa-audit.md#review-and-report-on-the-same-connection).
- The three legacy stdio tools now require an opt-in, as described above.
- Calling a legacy tool on a stdio server started without `--legacy-tools` returns an error naming the flag, the SDK option `serve({ legacyTools: true })` and the current audit tools, instead of a bare "not found".
- `init --mcp-source PATH` generates MCP entries that launch a local source checkout or an a11y-agent-kit npm tarball by absolute path. With `--write`, `init` creates missing settings files and prints entries for existing files so you can add them yourself. Omitting `--mcp-source` keeps the default launch pinned to published 0.2.0. See [local MCP setup](../examples/byoa-audit.md#configure-a-local-candidate).
- Findings can carry optional counterevidence and confidence rationale. Precheck flags possible duplicates for inspection, and reports distinguish missing, unavailable and unverified evidence where applicable.
- MCP report pages use `h3` for finding titles below the findings section. The HTML skip link is reachable with Tab in WebKit. The report tests cover keyboard navigation, embedded PNG decoding and selected Chromium accessibility-tree properties on synthetic reports.
- `init` points the agent to the audit skill shipped with the running build. The shorter skill links to detailed guidance for collection, evidence retrieval and review.
- A checkpoint that leaves out findings saved in the previous draft now says so. Its response lists them under `removedFindings`, with the path of the draft that still has them. Version 0.1.2 dropped them without a warning. The audit skill now says to send the saved findings again when adding axe candidates by ID.
- The submit response includes `htmlReport`, the `audit-report` command that renders the submitted proposal as local HTML. Without a reviewer configured at startup, the MCP review error names `A11Y_MCP_REVIEWER` and points to that command. An `a11y_audit_report` call without a review digest says what it needs. The README review section shows the render command.
- MCP tool listings mark only the fields a caller must send as required. Version 0.1.2 listed all nine `a11y_audit_start` manifest fields as required, although seven have defaults.

The source quickstart uses the SDK client, a synthetic loopback application and a synthetic review decision. Real coding-agent host behavior, manual assistive-technology checks and real third-party site validation are outside these checks. See [source verification and test scope](publication-boundary.md) and [coverage gaps](test-coverage.md).
