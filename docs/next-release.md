# Unreleased changes

These notes describe changes in the source tree since published 0.1.2.

- Public stdio can run another audit on the same connection after a successful submission or explicit close. Each new audit gets its own run ID. Use the CLI that created a saved draft to recover it.
- With a reviewer explicitly configured at startup, the stdio client can submit review decisions after receiving a successful submission reply. The client can then read bounded HTML pages for the exact review revision returned on that connection. Closing or replacing the run ends access to its pages. See [review and report setup](../examples/byoa-audit.md#review-and-report-on-the-same-connection).
- The three legacy stdio tools now require an opt-in. See the [migration from published 0.1.2](../examples/byoa-audit.md#mcp-connection) before changing a pinned configuration.
- Calling a legacy tool on a stdio server started without `--legacy-tools` returns an error naming the flag, the SDK option `serve({ legacyTools: true })` and the current audit tools, instead of a bare "not found".
- `init --mcp-source PATH` generates MCP entries that launch a local source checkout or an a11y-agent-kit npm tarball by absolute path. With `--write`, `init` creates missing settings files and prints entries for existing files so you can add them yourself. Omitting `--mcp-source` keeps the default launch pinned to published 0.1.2. See [local MCP setup](../examples/byoa-audit.md#configure-a-local-candidate).
- Findings can carry optional counterevidence and confidence rationale. Precheck flags possible duplicates for inspection, and reports distinguish missing, unavailable and unverified evidence where applicable.
- MCP report pages use `h3` for finding titles below the findings section. The HTML skip link is reachable with Tab in WebKit. The report tests cover keyboard navigation, embedded PNG decoding and selected Chromium accessibility-tree properties on synthetic reports.
- `init` points the agent to the audit skill shipped with the running build. The shorter skill links to detailed guidance for collection, evidence retrieval and review.
- A checkpoint that leaves out findings saved in the previous draft now says so. Its response lists them under `removedFindings`, with the path of the draft that still has them. Published 0.1.2 dropped them without a warning. The audit skill now says to send the saved findings again when adding axe candidates by ID.
- The submit response includes `htmlReport`, the `audit-report` command that renders the submitted proposal as local HTML. Without a reviewer configured at startup, the MCP review error names `A11Y_MCP_REVIEWER` and points to that command. An `a11y_audit_report` call without a review digest says what it needs. The README review section shows the render command.
- MCP tool listings mark only the fields a caller must send as required. Published 0.1.2 listed all nine `a11y_audit_start` manifest fields as required, although seven have defaults.

The source quickstart uses the SDK client, a synthetic loopback application and a synthetic review decision. Real coding-agent host behavior, manual assistive-technology checks and real third-party site validation are outside these checks. See [source verification and test scope](publication-boundary.md) and [coverage gaps](test-coverage.md).
