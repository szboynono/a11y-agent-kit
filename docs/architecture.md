# Architecture for contributors

Start at the boundary where a behavior changes. The package runs local browser
audits and binds observations to retained evidence. A separate reviewer records
decisions over that evidence.

## Entry points

| Surface | Entry | Responsibility |
| --- | --- | --- |
| CLI | [cli.js](../src/cli.js) | Parses commands, chooses an adapter, and sets output and exit status. Both package binaries route here. |
| SDK | [index.js](../src/index.js), [schema.js](../src/schema.js), [server.js](../src/server.js) | Defines the package surfaces `a11y-agent-kit`, `a11y-agent-kit/schema`, and `a11y-agent-kit/server`. |
| Stdio MCP | [server.js](../src/server.js), [audit/mcp.js](../src/audit/mcp.js) | Registers tools and owns the connection lifecycle. Modern tools delegate to the audit agent. |
| HTML delivery | [audit/report-html.js](../src/audit/report-html.js) | Reads report context and renders single-file or bounded HTML. The CLI route is `audit-report`. |

The legacy fix loop supports `analyze`, `verify`, and `check` and their MCP
equivalents. It has a documented manifest, a restricted rule set, and its own
stored results. Its support contract is described in the
[agent workflow example](../examples/agent-workflow.md).

## Ownership

| When changing | Start here |
| --- | --- |
| Audit actions, manifests, and WCAG selection | [audit/schema.js](../src/audit/schema.js) and the [2.1](../src/wcag21-aa.json) and [2.2](../src/wcag22-aa.json) catalogs. |
| Evidence policy, retained action arguments, and text-spacing targets | [audit/policy.js](../src/audit/policy.js). |
| A planned batch or incremental session | [audit/collect.js](../src/audit/collect.js) for batch, [audit/live.js](../src/audit/live.js) for live admission and sealing, and [audit/agent.js](../src/audit/agent.js) for request budgets and orchestration. |
| Browser behavior and page observations | [audit/browser.js](../src/audit/browser.js) runs browser observations. [audit/navigation.js](../src/audit/navigation.js) owns navigation rules. |
| Evidence files and checkpoints | [audit/store.js](../src/audit/store.js) writes and verifies original action records and audit documents. It owns collection structure validation and source freshness checks. [audit/checkpoint.js](../src/audit/checkpoint.js) owns draft versions and recovery. |
| Proposal and independent review | [audit/proposal.js](../src/audit/proposal.js) validates drafts against retained records. [audit/review.js](../src/audit/review.js) owns submission, review, and report checks. Review uses the checkpoint reader for provenance. Checkpoint uses the proposal validator directly. |
| Automated observations | [audit/axe-candidates.js](../src/audit/axe-candidates.js) owns rule-level sealed candidates and node-level adoption, which use different identifiers and evidence. [audit/inventory.js](../src/audit/inventory.js) owns inventory and maker dispositions. |
| Runtime release version | [package.json](../package.json) supplies the default init pin and the MCP server version. The release tests check distributed metadata and current documentation pins. |
| Presentation and bounded delivery | [audit/projection.js](../src/audit/projection.js) owns the agent read views and response limits. [audit/report-html.js](../src/audit/report-html.js) owns the report design tokens, view data, and page packing. |

The `audit-agent` JSONL adapter and modern MCP tools call the agent. The
`audit-live` JSONL adapter opens a live collection directly. The agent opens
a live collection and uses proposal validation for drafts. Collection calls
the browser and persists observations through the store. Derived review files refer to the original
records by path and digest. See [state machines](state-machines.md) for
transition rules and the associated tests.

## Verify a change

Run `npm test` for the tracked test suites. The
[architecture test](../test/architecture.test.js) checks conventional relative
ESM imports for cycles and exercises CLI paths that should run without loading
the MCP service. Use `node scripts/quickstart.mjs` for an end-to-end loopback
check of the CLI and stdio MCP paths. The
[publication boundary](publication-boundary.md) describes source verification
and release records. The [coverage notes](test-coverage.md) document the
scope of the shipped test corpus.
