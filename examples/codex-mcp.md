# Local MCP transport and host boundary

The source checkout's stdio server registers `a11y_audit_start`,
`a11y_audit_request`, `a11y_audit_close`, `a11y_audit_review`, and
`a11y_audit_report`, alongside the legacy analyze, verify, and evidence-check
tools. The [MCP setup](byoa-audit.md#mcp-connection) covers the released package
and this checkout. See [review and report on the same connection](byoa-audit.md#review-and-report-on-the-same-connection)
for the source checkout's post-submit tools.

To exercise the stdio protocol on a local fixture, run the source harness
from a checkout after `npm ci` and matching Chromium installation.

```sh
node scripts/quickstart.mjs
```

The official SDK client initializes stdio, starts a fixture audit, steps, reads,
views a local PNG path, checkpoints, explicitly submits its ACK and closes.
Visual judgments require actual inspection through the host image viewer or explicit [inline image delivery](../docs/mcp-images.md). This transport
smoke does not validate any particular Codex model/provider configuration.
