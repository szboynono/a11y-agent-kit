// Human help for `a11y-agent-kit --help`. Machine-readable usage errors stay JSON (see cli.js).
import packageJson from '../package.json' with { type: 'json' };

export const HELP = `a11y-agent-kit ${packageJson.version}: local accessibility audits for your own coding agent.

Quick scan (automated axe results only; nothing is reviewed):
  a11y-agent-kit scan <url> [--html [PATH.html]] [--json] [--dir PATH] [--install]
      Open <url> in Chromium, run axe-core and list the results as unreviewed candidates.
      Run "a11y-agent-kit scan --help" for details and exit codes.

Agent-reviewed audit:
  a11y-agent-kit init [URL] [--manifest PATH] [--mcp-source PATH] [--force] [--write] [--install]
      Write an audit manifest, check Chromium, and print the MCP server entry and a prompt for your agent.
  a11y-agent-kit serve [--legacy-tools]
      Start the MCP server on stdio. Your agent host runs this.

Audit records (JSON on stdout):
  audit manifest.json [--summary]
  audit-agent manifest.json
  audit-live manifest.json [--summary]
  audit-checkpoint-read checkpoint.json
  audit-submit-checkpoint audit.json checkpoint.json
  audit-submit audit.json findings.json [--summary]
  audit-review proposal.json adjudication.json [--out NEW_REVIEW.json] [--summary]
  audit-check report.json [--summary]
  audit-report REPORT.json [--out report.html] [--screenshots] [--bounded --out NEW_DIRECTORY]
  audit-inventory REPORT_PATH [DISPOSITIONS_PATH] [--limit 1..200] [--cursor TOKEN] [--write]

Legacy evidence commands:
  analyze manifest.json [--summary] | verify baseline.json [--summary] | check report.json [--summary]

Docs: https://github.com/szboynono/a11y-agent-kit#readme
`;
