# Connect your coding agent to the local evidence audit

The evidence audit supports local CLI and stdio MCP transports. Any host that can run local commands and read local files can use batch collection. Adaptive exploration additionally needs a persistent child process with writable stdin and readable stdout. Visual judgments need the host's local image viewer. No particular model, provider, account or global agent configuration is required by this tool.

Start with the [first-use instructions](first-use.md) for installation and report retrieval.

## MCP connection

Install matching Chromium as described in [first use](first-use.md). To run the published package in a stdio host that accepts `mcpServers`, add this entry to its configuration.

```json
{"mcpServers":{"a11y-agent-kit":{"command":"npx","args":["-y","a11y-agent-kit@0.3.1","serve"]}}}
```

If you installed Chromium with a custom `PLAYWRIGHT_BROWSERS_PATH`, set the same value in the server environment through your host configuration.

### Configure a local candidate

With the candidate checkout's dependencies installed (`npm ci`), run one of these commands from the app's project root.

```sh
node "../candidate checkout/src/cli.js" init --mcp-source "../candidate checkout" --write
node "../candidate checkout/src/cli.js" init --mcp-source "../packs/a11y-agent-kit-candidate-abc123.tgz" --write
```

A checkout entry starts `node` with the absolute path to its `src/cli.js`. A tarball entry uses `npm exec` with the absolute path to a local `npm pack` archive of a11y-agent-kit and runs its `a11y-agent-kit` binary. npm may install the archive and public dependencies when the host starts the server. Give each build a unique archive path and keep its bytes in place so npm can identify the intended build in its cache. Use a local drive for the archive on Windows. On POSIX, choose paths without literal backslashes.

Omit `--write` to print snippets for all three hosts. If a config file already exists, copy the printed entry into it yourself, then restart the host. Review writes still require explicit local authorization.

### Migrate from published 0.1.2

The three audit tools in both builds are `a11y_audit_start`, `a11y_audit_request` and `a11y_audit_close`. The three legacy tools are `a11y_analyze`, `a11y_verify` and `a11y_check_evidence`.

| Stdio server | Tools listed |
| --- | --- |
| Published 0.1.2, `serve` | Six: three audit tools and three legacy tools |
| 0.2.0, `serve` | Five: three audit tools plus `a11y_audit_review` and `a11y_audit_report` |
| 0.2.0, `serve --legacy-tools` | Eight: all five current audit tools and the three legacy tools with their original input schemas |

Update the pinned version in `.mcp.json`, `.cursor/mcp.json` or `.codex/config.toml` to 0.2.0. If your workflow uses a legacy tool, put `--legacy-tools` immediately after `serve`, as in this `mcpServers` example.

```json
{"mcpServers":{"a11y-agent-kit":{"command":"npx","args":["-y","a11y-agent-kit@0.3.1","serve","--legacy-tools"]}}}
```

For a global installation, the command is `a11y-agent-kit serve --legacy-tools`. For a local candidate, generate the entry with the instructions above and add `--legacy-tools` after `serve` in the same way. Update a pinned `npx` launch before adding the flag: 0.1.2 accepts plain `serve` only. After editing the entry, restart the server or host to reconnect and refresh the tool list. `init --write` leaves existing MCP configuration files alone.

For SDK stdio from `a11y-agent-kit/server`, call `serve({ legacyTools: true })` to include the same three legacy tools. The SDK's separate `createServer()` factory always includes them. Without the flag or option, a call to a legacy tool fails with an error that names the flag, the SDK option, the three current audit tools and this section.

Review writes remain disabled until a local operator explicitly configures a reviewer. See [review and report setup](#review-and-report-on-the-same-connection).

### Run an audit over MCP

Call `a11y_audit_start` with `{"manifest":{...}}`, using the manifest below. Pass its `runId` in `a11y_audit_request` with `{"runId":"RETURNED_ID","request":{...}}`. Use one of the six JSONL requests documented below (`step`, `read`, `inventory`, `view`, `checkpoint` or `submit`). Lifecycle calls run in order. MCP text results and errors are bounded to 20,000 UTF-8 bytes, and CLI responses retain the 65,536-byte cap. Inspect `success` and `error`, including for needs-review submission results.

Use step → read/view → checkpoint, retain the ACK digest, then explicitly submit that digest. Use `a11y_audit_close({runId})` to end collection and keep the draft. Disconnect, EOF and signals also retain drafts for recovery. The existing 60-attempt, action and time budgets apply. Wrong IDs and changed original evidence are rejected.

Public stdio admits one active audit per connection. After a successful submit or explicit close, call `a11y_audit_start` again and use the new `runId` for all requests and close. A failed start leaves the previous run and its ID in place. Explicitly close an expired run before starting another. If submit fails, correct and retry it while the run accepts requests. If the close call fails, reconnect before starting another audit. After close, use the [draft recovery commands](#batch-fallback-and-review). Version 0.1.2 and the trusted runtime profile require a new connection for each audit.

By default `view` returns the verified original local PNG path/hash. MCP hosts can opt into [inline PNG delivery](../docs/mcp-images.md) with top-level `imageOutput:"inline"`. Visual claims require inspecting the image, either in a local viewer or as an inline PNG. If the host cannot show images, use text evidence and disclose the missing visual scope. Do not treat the legacy analyze/verify tools as this audit or as permission to repair.

## Review and report on the same connection

Review writes start disabled. To authorize the stdio client to submit a review, the trusted local operator sets `A11Y_MCP_REVIEWER` to the reviewer's name in the server's startup environment. Give that connection only to a client you authorize to submit decisions under that name. The reviewer must use a different name from the auditor and explicitly declare independence. Human independence remains unverified.

Inspect original evidence through the local workflow before adjudicating. After receiving a successful `submit` response, call `a11y_audit_review` with its `runId` and `reportDigest` (as `proposalDigest`), `independentOfAuditor: true`, and the explicit `decisions` array from the [review input](#batch-fallback-and-review). The server supplies the startup reviewer name. The same evidence gates apply. Omitted findings stay unassessed and unsupported decisions stay queued. Each successful review call saves a new canonical revision and returns its `reviewDigest`.

Call `a11y_audit_report` with `runId`, `proposalDigest`, `reviewDigest` and optional `page` (default `1`). The response contains a brief summary and a read-only embedded `text/html` resource with up to 25 finding records and 500,000 UTF-8 bytes per page. The report uses finding numbers in proposal order and includes outcomes and evidence IDs. It omits original records, paths, selectors, private notes, names, and screenshots. The host can render or save the returned resource locally.

Stdio grants access from successfully written submit and review replies. If a reply is cancelled or its write fails, use the local CLI or SDK to recover any saved artifacts. A replacement takes effect when stdio writes its successful start reply. A failed or cancelled replacement leaves the previous run and receipts usable while the connection stays open. Explicit close and disconnect end access on that connection.

## Prepare the local target

Main documents and redirects stay on the manifest origin by default. See [redirect settings and subresource scope](remote-site.md#4-same-origin-declared-origins-and-blocked-navigation). Frozen network replay applies a stricter resource policy.

Version 0.1.2 adds optional `allowedOrigins` (extra exact origins) and `followRedirects` (follow redirects to those origins and same-host `http` to `https` upgrades, at most 5 hops); npm 0.1.1 rejects them as unknown manifest fields. A blocked navigation keeps its npm 0.1.1 error code and `details`, and adds a `navigation` field (`code: "AUDIT_NAVIGATION_BLOCKED"`) with `fromUrl`, `blockedUrl`, `redirectChain`, `reason` and an advisory `suggestedAction` in CLI JSON, JSONL and MCP. Credentials in URLs and HTTPS-to-HTTP redirects are always blocked. A cloud metadata address is blocked in every session. A public site is blocked from reaching any other address that one shared table classifies as not public (see the remote-site guide for the ranges). This applies whether the address is written as an IP literal or `localhost` name or reached through a DNS name that resolves to it. A start host that resolves to a private address, such as a local development or staging name, is not refused; it makes the session private. Only an answer that proves such an address blocks. A failed or timed-out lookup does not: the session's `dnsCheck` is reported as `degraded`, and a private target may then go undetected. A slow resolver costs at most one 2-second wait per navigation; a failed host is remembered for the session (up to 64 hosts) and not looked up again, unless it timed out only because its navigation had less than 2 seconds left. `198.18.0.0/15` is treated as public on purpose because fake-IP proxies use it. Addresses are checked, not pinned, so DNS rebinding is not stopped. See the [remote-site guide](remote-site.md#4-same-origin-declared-origins-and-blocked-navigation).

Use Node.js 22.12+ and npm. Run `npx -y playwright@1.64.1 install chromium` and keep your application running. Create its `evidence/` directory and save this as `evidence/audit-manifest.json`. Set `projectRoot` to the application's canonical absolute path and `url` to its running address. Generated manifests, proposals, reviews and host logs belong under that application's `evidence/`, outside its source fingerprint.

For a deployed or third-party site you are authorized to test, set `projectRoot` to a dedicated, empty workspace directory and `url` to the site's resolved canonical start URL (see the [remote-site guide](remote-site.md) and [audit-manifest-remote.json](audit-manifest-remote.json)). Keep everything under that workspace's `evidence/`. The kit does not crawl, sign in or bypass bot protection; avoid side-effecting actions on production sites.

```json
{
  "projectRoot": "/absolute/application",
  "url": "http://127.0.0.1:3000/",
  "standard": { "version": "2.2", "targetLevel": "AA" },
  "wallSeconds": 600,
  "maxActions": 180,
  "maxElements": 3000
}
```

Start with the [prompt for your agent](../README.md#copy-this-to-your-agent). Use the [audit skill](../skills/a11y-audit/SKILL.md).

New audit manifests accept optional `standard: {version: "2.1" | "2.2", targetLevel: "A" | "AA"}`. New collections default to **2.2 AA / 55 criteria** (31 A, 24 AA); 2.1 AA has 50, 2.1 A has 30, and 2.2 A has 31. Other versions and AAA are rejected. The same manifest works in CLI, MCP and audit-agent. Reports retain the normalized selection and catalog digest; historical reports without a selection remain original 2.1 AA, without upgrading their target or rewriting their bytes. Legacy v0 analyze/verify/check remains 2.1 AA. Ordinary website requests can reach external resources. Local artifact storage and absence of a product model API do not imply an offline browser or prevent your host from sending content to its configured model.

## Adaptive JSONL session

Start a child process and keep its stdin open:

```sh
npx -y a11y-agent-kit@0.3.1 audit-agent /absolute/application/evidence/audit-manifest.json
```

Read the initial `audit-agent-session` greeting before sending requests. Send one JSON object per line, wait for its response, and inspect `success`/`error`. Do not start a new process for each operation. The manifest has no predeclared `actions` for this mode.

Pair responses with requests in order. `read` returns a projection object directly (for example `success`, `nodes`, `pagination`), without the `tool:"read"` envelope used by other operations. A closing response may also arrive on deadline; handle it as terminal rather than another read result.

For changing pages, first follow the [readiness and screenshot procedure](../skills/a11y-audit/SKILL.md#collect-and-explore): `wait_for` an observed explicit condition, then acquire a new snapshot before screenshot. Preserve failures; retry that sequence at most once within budget. Continued changes leave visual evidence unresolved; fixed delays and old state cannot establish stability.

```jsonl
{"tool":"step","actions":[{"action":"snapshot"},{"action":"screenshot"}]}
```

Use the actual successful evidence IDs returned by `step`. If these are `ev-0001` (snapshot) and `ev-0002` (screenshot), the next requests can be:

```jsonl
{"tool":"read","evidenceId":"ev-0001"}
{"tool":"read","evidenceId":"ev-0001","options":{"view":"nodes","fields":["tag","attributes","text","rect"],"limit":25}}
{"tool":"view","evidenceId":"ev-0002"}
```

For node paging, pass `pagination.next` unchanged as the next request's `options`. Deferred field handles use `view:"field"`; concatenate their `data` chunks and JSON-parse the result. Step rows for `press` already show `focus` and `defaultPrevented` (`true` = the page cancelled that keydown, not proof that controls are unreachable; `null` = unknown). The full element is in the record: read `{"view":"field","field":"/after/active"}` on the press record (`/before/active` is the element focused before it); `/result/focusedElement` is not set there, and an `AUDIT_FIELD_ABSENT` error lists the nearest existing paths. Retain original truncation flags: complete paging cannot recover content never captured. `view` returns the verified original PNG path/hash; open it with your host image viewer. Text responses are capped at 65,536 UTF-8 bytes; PNG bytes remain outside JSON text.

`press` takes Playwright key names (case-sensitive): `Tab`, `Shift+Tab`, `Enter`, `Escape`, `ArrowDown`, `Space`, joined with `+` for modifiers (`Control+/`, `ControlOrMeta+/`). `Ctrl`, `Cmd`, `Esc` and lower-case `tab` are unknown names and fail the press with an error row. A printed symbol is pressed as itself: `?` reaches the page as `key:"?"`, `Shift+/` as `key:"/"` with `shiftKey:true`, and `Control+/` as `key:"/"` with `ctrlKey:true`.

Use `inventory` to list retained axe observations and check the unresolved count. Each page uses a request attempt and performs no browser action. If `inventory.pagination.next` is present, pass it unchanged as the next `inventory` request's `options`.

```jsonl
{"tool":"inventory","options":{"limit":100}}
```

Continue using observed selectors and actions documented in the [audit skill](../skills/a11y-audit/SKILL.md). Save a checkpoint after meaningful candidate/evidence changes:

```jsonl
{"tool":"checkpoint","proposal":{"auditor":{"name":"Your auditor"},"findings":[]}}
```

The empty list above demonstrates the envelope only. Actual findings require the skill's full schema, original evidence/node IDs, applicability, exceptions and scope. Check the ACK's `checkpointPath`, `checkpointDigest` and version. Checkpoints remain `draft/needs_review/scoreable:false` and allow further exploration. Do not replace unresolved candidates with an empty list to appear complete.

When ready, submit the acknowledged version explicitly:

```jsonl
{"tool":"submit","checkpointDigest":"sha256:REPLACE_WITH_ACKNOWLEDGED_DIGEST"}
```

This seals collection and creates a **needs-review proposal**, not confirmed findings. Alternatively send `{"command":"finish"}` or EOF to close without submitting; save the closing `sourceAudit` and checkpoint paths. Defaults allow 600 seconds, exploration through 480 seconds, 180 actions and 60 attempted operations. Reads, views, checkpoints, errors and host idle time consume the relevant budgets. Leave room for submission; timeout is incomplete.

For a transport smoke only, redirect [audit-agent-smoke.jsonl](audit-agent-smoke.jsonl) into the command and capture stdout under the application's `evidence/`. It assumes the first two actions succeed; it does not adapt to failures, inspect the returned image or perform an audit. Expected final status is `incomplete`, exit **1**, a retained empty draft, and no automatic proposal.

## Batch fallback and review

A host without persistent process support can collect a fixed plan:

```sh
npx -y a11y-agent-kit@0.3.1 audit /absolute/application/evidence/audit-manifest.json --summary
```

Without `actions`, this collects a bounded initial DOM/axe/visual/spacing/keyboard sample. Read returned local artifacts and use the skill's proposal schema. Each batch starts a fresh browser; keep all evidence for one claim in one collection. Batch mode has no live checkpoint/read/view operations.

Use actual returned paths for submission, independent review and integrity/source freshness:

```sh
npx -y a11y-agent-kit@0.3.1 audit-submit AUDIT_REPORT.json FINDINGS.json --summary
npx -y a11y-agent-kit@0.3.1 audit-review PROPOSAL_REPORT.json REVIEW.json --summary
npx -y a11y-agent-kit@0.3.1 audit-check REVIEWED_REPORT.json --summary
```

Recover a saved draft after close with the CLI version that created it. For audits started from source, use the same checkout and the actual paths returned by the audit.

```sh
node "/absolute/path/to/a11y-agent-kit/src/cli.js" audit-checkpoint-read CHECKPOINT.json
node "/absolute/path/to/a11y-agent-kit/src/cli.js" audit-submit-checkpoint AUDIT_REPORT.json CHECKPOINT.json
```

For a draft created by the published 0.3.1 server, use its CLI.

```sh
npx -y a11y-agent-kit@0.3.1 audit-checkpoint-read CHECKPOINT.json
npx -y a11y-agent-kit@0.3.1 audit-submit-checkpoint AUDIT_REPORT.json CHECKPOINT.json
```

For a draft created by 0.3.0, 0.2.0 or 0.1.2, run the same commands with that version in place of `0.3.1`.

Parse JSON even on a nonzero exit. Draft reads, recovered proposals, and submissions awaiting review return exit 1 by design. `audit-agent` exits 0 only after explicit successful submission; inspect the proposal's `needs_review` status anyway. Errors/incomplete/expired states are not an accessible-site result. `audit-check:current` means intact evidence and matching source, not semantic approval. Only independently supported claims satisfying the evidence contracts enter `confirmedFindings`. Whole-page conformance remains `not_assessed`; no real screen-reader evidence is supplied here.

`audit-review` returns exit **2** when it saves a report with `status:"partial"`, with a message naming the saved file. Exit0 means a saved review with no queued findings; errors still return exit1. Capture stdout JSON and the exit code (handle the command explicitly under `set -e`), inspect `status`/errors, and use the returned `reportPath` for subsequent commands. Keep these as separate steps, not an `&&` success chain. A reviewer's `verdict:"insufficient"` remains in `verificationQueue` as `needs_review`. An error receipt or absent `reportPath` is not a partial report. Saved means written and closed, not a crash-safe storage guarantee.

You may submit any subset of decisions, including an empty list. Unknown or duplicate finding IDs are rejected. Omitted findings remain in the original denominator as unassessed, with `reviewProgress` reporting submitted and unassessed counts. An empty list assesses nothing. To choose a new exclusive output filename, use `audit-review PROPOSAL_REPORT.json REVIEW.json --out /absolute/external/review.json --summary`. Its parent directory must already exist without symlinks. The destination must be directly in the collection's own canonical run directory or outside the audited project and every other audit run; source paths and foreign run paths are rejected before writing. Existing files are never replaced. A copied proposal must still be opened at its original `reportPath`; there is no automatic redirect.

New reviews declare `directEvidencePolicy:"dom-predicates-v1"`. An ordinary nonvisual decision cites `directEvidence:{evidenceId,nodeIds,criterionClause,explanation}` using a successful referenced same-state DOM record and the exact criterion token. Citations alone cannot confirm a finding. The implemented ordinary predicate is missing programmatic name under4.1.2: it checks complete retained naming fields/attributes, label relations, rendered component evidence and a supported component kind. Native text/number inputs and focusable sliders use their naming receipts; native buttons additionally need an `inspect` record whose target-scoped browser ARIA snapshot has an empty button name. Naming attributes, label text, truncated receipts or unsupported component types keep the claim queued. Other ordinary criteria, including1.3.1, have no implemented semantic predicate and remain queued; truncated ancestry cannot establish relationships. Reviewer applicability, scope and exception checks still apply.

Visual, keyboard and status claims use their own evidence requirements. The reviewer still evaluates each claim after the tool checks its prerequisites. Historical declaration-only and `dom-citations-v1` reviews preserve their original bytes but `audit-check` returns `needs_review`, with `reviewPolicy` and `requiresReReview:true`. Summaries label them; HTML and inventory display their earlier confirmations as needing re-review. They are not current-policy confirmations.

## Read and print the HTML report

The report header shows the report state (draft checkpoint, awaiting review, or independently reviewed), the audited page, and the notice that the report is not a conformance certification. The summary counts findings by review status and by source and lists the success criteria that have findings. A criterion with no finding is not a pass. Findings are grouped by success criterion. Each card shows status, source, target, scope, observation, and any review verdict. Reproduction steps, the author's rationale, evidence IDs, and missing evidence are collapsed under each card. Screenshots embedded with `--screenshots` are inside the collapsed Evidence section. The observation inventory is collapsed below its counts. When every recorded evidence path is in one directory, the table caption names that directory and each row shows only the file name. Otherwise rows show full paths.

The page contains no script and follows the system light or dark setting. Printing uses the light colors. Browsers that support the `::details-content` selector (Chrome 131, Safari 18.4, Firefox 143, or later) print every collapsed section expanded. Older browsers print collapsed sections closed, so their printouts omit that content. In those browsers, open each section before printing, or use the JSON report as the complete record.

## Export a large HTML report

Pass a checkpoint, proposal, or reviewed report. Choose a new output directory.

```sh
npx -y a11y-agent-kit@0.3.1 audit-report REPORT.json --bounded --out evidence/a11y-report-pages
```

Open `index.html`. Keep it and the numbered detail pages together. The JSON receipt lists every generated path, UTF-8 byte size, and card count. Each file is smaller than 500,000 UTF-8 bytes. Each detail page contains at most 50 finding cards in their original order. Counts refer to the saved observations. Review status and limitations apply to the whole report.

Screenshots are opt-in with `--screenshots`. Embedded pixels count against the page size and remain subject to the image count, size, and hash checks. The renderer embeds each screenshot under its first citing finding across the report. If a card or the index cannot fit, the command fails before creating output. An I/O failure can leave an incomplete directory. Check for `status: "ok"` in the receipt.

## Exercise the source harness

Run this from the source checkout after `npm ci` and matching Chromium installation. The npm package omits this script.

```sh
node scripts/quickstart.mjs
```

The script serves an owned synthetic fixture on loopback and writes fresh local
results under `evidence/byoa-quickstart/`. It uses returned artifact paths and
checkpoint digests. On one MCP stdio connection, the script submits the
acknowledged checkpoint, records a synthetic review with an explicitly configured
reviewer, and reads bounded HTML for the returned review digest. It then starts a
second audit on that connection, verifies that the previous report is no longer
accessible, and closes the audit and connection. For `view`, the script checks
that the returned local PNG file is nonempty. See
[source verification and test scope](https://github.com/szboynono/a11y-agent-kit/blob/main/docs/publication-boundary.md) for the static verifier
and the limits of this exercise.
