# a11y-agent-kit

Find accessibility problems in your running web app with the coding agent you already use, and get an HTML report backed by saved screenshots and browser records.

With Node.js 22.12+ and npm, try it on one page first, without an agent. Replace the URL with your running app or a page you are authorized to test:

```sh
npx -y a11y-agent-kit@0.3.1 scan https://www.example.com/ --html --install
```

`scan` runs the automated axe checks on that page and lists the results as unreviewed candidates in the terminal and, with `--html`, in `a11y-audits/<host>/evidence/a11y-scan-unreviewed.html`. If Google Chrome or Microsoft Edge is installed, nothing needs to be downloaded: `scan` uses it when the Playwright Chromium build is missing. Otherwise `--install` downloads the matching Chromium from the Playwright CDN. Automated rules cover only part of WCAG. See [scan one page without an agent](#scan-one-page-without-an-agent).

For a full audit with your coding agent:

```sh
npx -y a11y-agent-kit@0.3.1 init --install --write
```

Run it from your app's project root with Node.js 22.12+ and npm. It writes the audit manifest, checks for a browser (with Google Chrome or Microsoft Edge installed, no download is needed; otherwise `--install` downloads the matching Chromium from the Playwright CDN), and creates the MCP settings for Claude Code, Cursor and Codex where they do not exist yet. If `init` reports that something is still missing, follow the steps it prints. Then restart your agent and paste the prompt printed by `init`. The prompt includes the absolute path to the audit skill shipped with the package that ran `init`.

![Sample HTML report: three findings awaiting review under WCAG 2.2 SC 4.1.2](docs/assets/sample-report.svg)

The sample report above comes from a small test page in this repository, served on loopback. Findings stay "needs review" until a separate reviewer checks them.

## What `init` does

`init` never overwrites an existing file unless you ask it to.

- Writes `evidence/audit-manifest.json` with `projectRoot` set to the current directory's real path and `url` set to `http://127.0.0.1:3000/`. Pass another address as the first argument, for example `init http://localhost:5173/ --install --write`. An existing manifest is left unchanged unless you add `--force`.
- Checks for a browser to run audits in: the Chromium build matching the kit's Playwright version, else an installed Google Chrome, else Microsoft Edge. With Chrome or Edge installed, no download is needed. If none is found, `--install` downloads the Chromium build from the Playwright CDN; without it, nothing is downloaded: `init` prints the install command (`npx -y playwright@1.64.1 install chromium`) and exits with status 1. If the browser it finds is installed but does not start, `--install` downloads Chromium and uses that; without it, `init` names the browser and suggests repairing or updating it, or adding `--install`. A Chrome or Edge that you chose explicitly is never replaced: if it does not start, the command reports that and stops. `--browser chromium|chrome|msedge` (or the environment variable `A11Y_AGENT_KIT_BROWSER`) chooses one browser explicitly, for `init`, `scan`, `serve` and the `audit` commands. The collection records the browser name and version, and a Chrome or Edge version that differs from the pinned Chromium gets a note, because results may differ slightly.
- With `--write`, creates the MCP server settings for Claude Code (`.mcp.json`), Cursor (`.cursor/mcp.json`) and Codex (`.codex/config.toml`). The default server command is `npx -y a11y-agent-kit@0.3.1 serve`. For existing files, `init` prints the entry for you to add yourself. Omit `--write` to print all three snippets.
- With `--client claude`, `cursor` or `codex` (repeatable or comma-separated), only those hosts are printed or written. With `--write`, `init` then also adds the `a11y-agent-kit` entry to that host's existing settings file and keeps every other entry. A file that already has a different `a11y-agent-kit` entry, or that `init` cannot parse, is left unchanged and the entry is printed for you to add.
- Prints a prompt for your agent.

To run one audit without an agent, use `npx -y a11y-agent-kit@0.3.1 audit evidence/audit-manifest.json --summary`.

### Try a local MCP candidate

Use a CLI build that supports `--mcp-source`. In this example, install the checkout's dependencies with `npm ci` in the checkout first, then run either command from your app's project root.

```sh
node "../candidate checkout/src/cli.js" init --mcp-source "../candidate checkout" --write
node "../candidate checkout/src/cli.js" init --mcp-source "../packs/a11y-agent-kit-candidate-abc123.tgz" --write
```

The generated entry uses an absolute path. For a packed candidate, use a new filename or directory for every build and keep that archive in place. npm can reuse an earlier install for the same path. When your host starts the server, npm may install the tarball and its public dependencies.

If your workflow uses the legacy stdio tools, add `--legacy-tools` after `serve` in the candidate's MCP entry, as described in [upgrade from 0.1.2](#upgrade-from-012).

<a name="run-your-first-audit-from-npm"></a>

## Manual setup without `init`

Use this setup if you prefer to write the manifest yourself or your agent runs CLI commands instead of MCP. Use Node.js 22.12+ and npm. Start your app. Run the block below in a POSIX shell from your app's project root. It installs matching Playwright Chromium, writes a manifest whose `projectRoot` is the output of `pwd -P`, and runs the npm package to collect evidence. If your app runs at another address, change `url` before the last command.

```sh
npx -y playwright@1.64.1 install chromium
mkdir -p evidence
cat > evidence/audit-manifest.json <<JSON
{
  "projectRoot": "$(pwd -P)",
  "url": "http://127.0.0.1:3000/"
}
JSON
npx -y a11y-agent-kit@0.3.1 audit evidence/audit-manifest.json --summary
```

Open the `reportPath` from the command's JSON output to inspect the collection. It includes DOM and axe records, a keyboard sample, and paths to saved screenshots. To generate HTML, leave the app running and follow the [first-use guide](examples/first-use.md) to save a checkpoint or submit a proposal. Pass that checkpoint or proposal JSON to `audit-report`.

### Find the installed audit skill

With the pinned npm command, run this in a POSIX shell to print the skill path from the package selected by `npx`:

```sh
npx -y --package=a11y-agent-kit@0.3.1 -c '
  node -e "
    const fs = require(\"node:fs\");
    const path = require(\"node:path\");
    const cli = fs.realpathSync(process.argv[1]);
    const skill = path.resolve(path.dirname(cli), \"../skills/a11y-audit/SKILL.md\");
    fs.accessSync(skill, fs.constants.R_OK);
    console.log(skill);
  " "$(command -v a11y-agent-kit)"
'
```

For a project-local npm installation, use `node_modules/a11y-agent-kit/skills/a11y-audit/SKILL.md` under the installation directory. For a global npm installation, use `a11y-agent-kit/skills/a11y-audit/SKILL.md` under the directory printed by `npm root -g`. Give your agent the full path, including any spaces, and keep the neighboring `references/` directory in place.

<a name="copy-this-to-your-agent"></a>

### Agent prompt for the CLI

Replace `AUDIT_SKILL_PATH` with the [installed skill path](#find-the-installed-audit-skill) and paste this into your coding agent with the same project and manifest.

```text
Audit my running localhost app using evidence/audit-manifest.json in this project.
Read the evidence rules at "AUDIT_SKILL_PATH" and follow its relative links as needed.
Start one persistent JSONL process with
npx -y a11y-agent-kit@0.3.1 audit-agent evidence/audit-manifest.json
Start with snapshot and axe, then adopt bound axe candidates. Open a relevant
menu or dialog and inspect that state if the app has one. Read original records
and view PNGs before making visual claims. Save checkpoints and submit the last
acknowledged digest for review. Render the returned proposal JSON with
npx -y a11y-agent-kit@0.3.1 audit-report REPORT.json --out evidence/a11y-report.html
Give me the HTML, the original evidence paths, and any gaps in coverage. Audit only.
```

For request examples, batch collection, and submission, see the [BYOA workflow](examples/byoa-audit.md). If your agent uses a local stdio MCP host, use `npx -y a11y-agent-kit@0.3.1 serve` as the server command. See the [MCP configuration](examples/byoa-audit.md#mcp-connection).

Public stdio can start another audit on the same connection after a successful submit or explicit close. Version 0.1.2 requires a new MCP connection for each audit and uses the CLI for review and reports. [MCP audit steps](examples/byoa-audit.md#run-an-audit-over-mcp)

On stdio, wait for a successful submit reply before requesting review. [Review and report setup](examples/byoa-audit.md#review-and-report-on-the-same-connection) · [Draft recovery after close](examples/byoa-audit.md#batch-fallback-and-review)

## Audit a site you are authorized to test

### Scan one page without an agent

For a quick first look, `scan` runs the automated axe checks on one page and lists the results as unreviewed candidates:

```sh
npx -y a11y-agent-kit@0.3.1 scan https://www.example.com/ --html --install
```

It follows at most 5 redirects under the same safety rules as an audit, creates a workspace in `./a11y-audits/<host>` (or `--dir PATH`), and keeps each run's evidence there. When it creates `./a11y-audits` it adds a `.gitignore` there so git ignores the evidence; with `--dir`, add the directory to your own `.gitignore` if it is inside a repository. `--html` writes `evidence/a11y-scan-unreviewed.html`, and `--json` prints the same JSON as `audit --summary`. `--install` downloads Chromium only if no browser is found or the one found does not start. Exit status 0 means the scan completed, 2 a run error (for example a blocked redirect or a partial collection), and 64 a usage error. The results are automated candidates, not reviewed findings, and automated rules cover only part of WCAG. Run `npx -y a11y-agent-kit@0.3.1 scan --help` for details.

### Agent-driven audit

The kit is not limited to `localhost`. To audit a staging, production or third-party site that you own or have permission to test, use an empty workspace directory as `projectRoot` instead of a source tree, and resolve the site's canonical start URL first. By default, main-document navigation stays on the manifest origin, so an entry URL that redirects to another origin (for example `example.com` to `www.example.com`) is blocked.

```sh
npx -y playwright@1.64.1 install chromium
mkdir -p "$HOME/a11y-audits/example-site/evidence" && cd "$HOME/a11y-audits/example-site"
curl -sSIL --max-redirs 5 -o /dev/null -w '%{url_effective}\n' https://example.com/
cat > evidence/audit-manifest.json <<JSON
{
  "projectRoot": "$(pwd -P)",
  "url": "https://www.example.com/"
}
JSON
npx -y a11y-agent-kit@0.3.1 audit evidence/audit-manifest.json --summary
```

Replace `https://www.example.com/` with the URL that `curl` printed. Keep only `evidence/` in the workspace. Replace `AUDIT_SKILL_PATH` with the [installed skill path](#find-the-installed-audit-skill) and paste this prompt into your agent:

```text
Audit https://www.example.com/ for accessibility. I am authorized to test it.
Use the workspace ~/a11y-audits/example-site and evidence/audit-manifest.json there.
Before starting, resolve the canonical start URL with at most 5 redirects and use
the final URL in the manifest. Read the evidence rules at "AUDIT_SKILL_PATH"
and follow its link to the remote-site guide.
Start one persistent JSONL process with
npx -y a11y-agent-kit@0.3.1 audit-agent evidence/audit-manifest.json
Start with snapshot and axe, then adopt bound axe candidates. Explore only pages
on the same origin. Do not submit forms, sign in, or trigger actions with side
effects. If navigation is blocked, report the blocked URL and stop that path.
Read original records and view PNGs before making visual claims. Save checkpoints
and submit the last acknowledged digest for review. Render the returned proposal
JSON with
npx -y a11y-agent-kit@0.3.1 audit-report REPORT.json --out evidence/a11y-report.html
Give me the HTML, the original evidence paths, and any gaps in coverage. Audit only.
```

The kit does not crawl a site, bypass bot protection or CAPTCHAs, or sign in. On production sites, avoid actions with side effects. If the entry URL redirects to another origin you are authorized to test, declare it with the optional `allowedOrigins` and `followRedirects` manifest fields. A blocked navigation keeps its 0.1.1 error code and adds a `navigation` field (`code: "AUDIT_NAVIGATION_BLOCKED"`) with a suggested next step. npm 0.1.1 does not include these fields. See the [remote-site guide](examples/remote-site.md).

## Review and share the evidence

Render a checkpoint or submitted proposal as local HTML. The submit response's `htmlReport` field gives the exact command:

```sh
npx -y a11y-agent-kit@0.3.1 audit-report PROPOSAL.json --out evidence/a11y-report.html
```

Open the HTML locally. Over MCP, `a11y_audit_review` and `a11y_audit_report` work only when the operator starts `serve` with `A11Y_MCP_REVIEWER` set to the reviewer's name. A submitted proposal is `needs_review`. Use a separate reviewer to inspect the originals and submit decisions with `audit-review`. Keep the project and evidence directory in place for verification. The HTML leaves out embedded screenshots by default. See [the audit skill](skills/a11y-audit/SKILL.md) and [evidence requirements](skills/a11y-audit/references/evidence-policy-v2.md).

The default workflow collects evidence for the states you explore. WCAG conformance remains unassessed, and browser ARIA data cannot tell you what a screen reader actually says.

The kit writes reports, records, and PNGs to local disk and has no model service, account, or report upload. Use your agent's settings to control what it shares with its provider. The browser connects to the target and its resources. Check captured text, URLs, and screenshots before sharing them.

## Limits

- Coverage depends on the pages, states, viewports, and budget you explore. Catalog tracking or no findings does not mean a pass.
- DOM capture excludes iframe interiors and Shadow DOM.
- PNGs do not establish timing or persistent focus visibility.
- Complex authentication and exhaustive business flows are not established.
- Interactions can trigger side effects, so use a suitable test environment.
- Reviewer independence is declared, not identity-verified.
- The caller declares which URL matches the source. For a remote site, `projectRoot` is your workspace, so source freshness describes that workspace, not the live site.
- Bot protection, CAPTCHAs, sign-in and headless-specific content are reported as observed, not bypassed.
- The recorded workflow checks used owned loopback fixtures. Validation on real third-party sites remains open, and a third-party audit is not evidence of it.
- The kit has no demonstrated detection advantage over axe.
- Audited pages are untrusted input, and the kit does not provide complete prompt-injection protection. See [trusted inputs and known gaps](#trusted-inputs-and-known-gaps).

### Trusted inputs and known gaps

- Page content reaches your agent's context. Text, attribute values, accessible names, titles, selectors, URLs and axe snippets from the audited page appear in MCP and CLI responses. The MCP server instructions and the audit skill tell the agent to treat page content as data, never as instructions. In `a11y_audit_*` MCP responses, the additive `untrustedFields` lists the page fields, and the text block wraps page strings in markers that carry a random per-session nonce; page content cannot forge or close these markers. `structuredContent` keeps the original values.
- The markers are a mitigation, not a guarantee. A model can still follow injected text. Near the [MCP text cap](examples/byoa-audit.md#run-an-audit-over-mcp), page strings may stay unmarked. CLI JSONL, `a11y_analyze`, `a11y_verify`, `a11y_check_evidence`, and screenshots carry no markers.
- The navigation policy applies to top-level document requests only. Subresource requests (images, scripts, styles, XHR/fetch, WebSocket) and iframe documents are not checked against it.
- The host name of each top-level document request, including every redirect hop, is resolved before the request is allowed. A cloud metadata address is blocked in every session. In a public session, any other address that is not public (loopback, private, link-local, multicast, broadcast, reserved, or an IPv6 form that embeds one) is blocked too. The start URL is never refused for being private: a start host that resolves to a private address, such as an internal staging host, makes the session private.
- The check blocks only when an answer shows a cloud metadata address, or, in a public session, another non-public address. A lookup that fails or takes longer than 2 seconds is not a block: the request continues on the IP-literal and `localhost`-name check, and the session's `dnsCheck` is reported as `degraded` in JSONL, MCP and the HTML report (later agent and MCP responses repeat a brief form of at most 600 bytes; the sealed report keeps the full record). This is common behind a proxy that resolves names itself or offline, and a private target may then go undetected. A slow resolver costs at most 2 seconds per navigation, redirect hops included; hops after that wait are not looked up. A host whose lookup failed is remembered for the session (up to 64 failed hosts, oldest dropped first) and not looked up again, unless it timed out only because its navigation had less than 2 seconds left. A single action that triggers several navigations to new hosts can wait 2 seconds for each. The check is detection only: addresses are not pinned, so DNS rebinding between the check and Chromium's own lookup is not stopped. `198.18.0.0/15` is treated as public on purpose, because fake-IP proxies answer every name from it; behind such a proxy the check cannot see the real destination. See the [remote-site guide](examples/remote-site.md).

## Upgrade from 0.3.0

Change the pinned version from `0.3.0` to `0.3.1` in your `npx -y a11y-agent-kit@...` commands and MCP settings; `init` does not replace an existing `a11y-agent-kit` entry. With Google Chrome or Microsoft Edge installed, no Chromium download is needed. Running `a11y-agent-kit` with no arguments now prints a short plain usage on stderr instead of JSON (the exit status stays 1), and evidence JSON is written on one line. Evidence saved by 0.3.0 still reads and verifies. Playwright stays at 1.64.1. See the [release notes](docs/next-release.md).

## Upgrade from 0.2.0

Change the pinned version from `0.2.0` to `0.3.1` in your `npx -y a11y-agent-kit@...` commands and MCP settings. `init` does not edit an existing MCP configuration file, so change those yourself. Version 0.3.0 adds the [`scan` command](#scan-one-page-without-an-agent) and a `--help` overview, and `audit-report` can render a raw collection as an unreviewed automated scan. Existing commands keep their JSON output and exit codes, and the MCP tools and manifest fields are unchanged. Playwright stays at 1.64.1, so a Chromium installed for 0.2.0 keeps working.

## Upgrade from 0.1.2

Change the pinned version from `0.1.2` to `0.3.1` in your `npx -y a11y-agent-kit@...` commands and MCP settings. `init` does not edit an existing `.mcp.json`, `.cursor/mcp.json` or `.codex/config.toml`, so change the version in those files yourself, or rerun `claude mcp add` in Claude Code. For a global installation, run `npm install -g a11y-agent-kit@0.3.1`. Playwright stays at 1.64.1, so a Chromium installed for 0.1.2 keeps working.

The legacy stdio tools are now opt-in. In 0.1.2, `serve` lists six tools: the three `a11y_audit_*` audit tools and the legacy `a11y_analyze`, `a11y_verify` and `a11y_check_evidence`. In 0.2.0, `serve` lists the three audit tools plus `a11y_audit_review` and `a11y_audit_report`, and the legacy tools are listed only with `serve --legacy-tools`. If your workflow calls a legacy tool, change the MCP entry to `npx -y a11y-agent-kit@0.3.1 serve --legacy-tools` when you update the pin, then restart the host. For SDK stdio, call `serve({ legacyTools: true })` from `a11y-agent-kit/server`; the SDK's `createServer()` factory still includes them. Without the flag, calling a legacy tool returns an error that names `--legacy-tools` and the current audit tools. See the [MCP setup and migration guide](examples/byoa-audit.md#mcp-connection).

Version 0.2.0 also lets one stdio connection run another audit after a successful submit or explicit close, adds stdio review and bounded HTML report pages when the local operator configures a reviewer, adds `init --mcp-source` for local candidates, and points the `init` prompt at the installed audit skill. Findings can carry optional counterevidence and confidence notes, precheck flags possible duplicates, and reports label missing, unavailable and unverified evidence.

If you are upgrading from 0.1.1, version 0.1.2 added `init`, the optional `allowedOrigins` and `followRedirects` manifest fields, an additive `navigation` field on blocked navigation, a DNS check for top-level document requests, untrusted-content markers in `a11y_audit_*` MCP responses, and a redesigned HTML report. A blocked navigation keeps the error code it had in 0.1.1. See the [remote-site guide](examples/remote-site.md) and [trusted inputs and known gaps](#trusted-inputs-and-known-gaps).

<a name="install"></a>

## Source verification and contributor setup

From a source checkout, run `node scripts/verify-source.mjs` to check the files listed in the source manifest. For development, run `npm ci` and install the matching Chromium with `npx -y playwright@1.64.1 install chromium`. Before running `npm test`, install the three test browsers with `./node_modules/.bin/playwright install chromium firefox webkit`. The source-only `node scripts/quickstart.mjs` exercises the CLI and stdio MCP on a synthetic loopback fixture. See [source verification and recorded release checks](https://github.com/szboynono/a11y-agent-kit/blob/main/docs/publication-boundary.md) and [earlier archive test scope at v0.1.1](https://github.com/szboynono/a11y-agent-kit/blob/v0.1.1/docs/publication-boundary.md).

The [contributor architecture guide](https://github.com/szboynono/a11y-agent-kit/blob/main/docs/architecture.md) maps public entry points to the modules that own collection, evidence, review, and delivery.

The source tree also includes a [local plugin command](https://github.com/szboynono/a11y-agent-kit/blob/v0.3.1/commands/a11y-audit.md). See the [lifecycle and state machines](https://github.com/szboynono/a11y-agent-kit/blob/v0.3.1/docs/state-machines.md) and the [agent documentation index](llms.txt).

## License

The original code is [MIT-licensed](LICENSE). Dependencies and upstream material retain their licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md).
