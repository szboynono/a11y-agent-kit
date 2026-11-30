# Local MCP transport and host boundary

The source checkout's stdio server exposes five audit tools by default.
Scripts using the legacy analyze, verify or evidence-check tools need
`serve --legacy-tools` when they switch to this checkout. See the [MCP setup](byoa-audit.md#mcp-connection)
and [review and report on the same connection](byoa-audit.md#review-and-report-on-the-same-connection).

To exercise the stdio protocol on a local fixture, run the source harness
from a checkout after `npm ci` and matching Chromium installation.

```sh
node scripts/quickstart.mjs
```

The official SDK client initializes stdio, starts a fixture audit, steps, reads,
views a local PNG path, checkpoints, explicitly submits its ACK and closes.
Visual judgments require actual inspection through the host image viewer or explicit [inline image delivery](../docs/mcp-images.md). This transport
smoke does not validate any particular Codex model/provider configuration.
