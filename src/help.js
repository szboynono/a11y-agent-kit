// Human help for `a11y-agent-kit --help`. Machine-readable usage errors stay JSON (see cli.js).
import packageJson from '../package.json' with { type: 'json' };

export const KIT_VERSION = packageJson.version;

export const HELP = `a11y-agent-kit ${packageJson.version}: local accessibility audits for your own coding agent.

Quick scan (automated axe results only; nothing is reviewed):
  a11y-agent-kit scan <url> [--html [PATH.html]] [--json] [--dir PATH] [--browser NAME] [--install]
      Open <url> in a Chromium-based browser, run axe-core and list the results as unreviewed candidates.
      Run "a11y-agent-kit scan --help" for details and exit codes.

Agent-reviewed audit:
  a11y-agent-kit init [URL] [--manifest PATH] [--mcp-source PATH] [--client claude|cursor|codex] [--browser NAME] [--force] [--write] [--install]
      Write an audit manifest, check the browser, and print the MCP server entry and a prompt for your agent.
  a11y-agent-kit serve [--browser NAME] [--legacy-tools]
      Start the MCP server on stdio. Your agent host runs this.

Browser: the first installed of Playwright Chromium, Google Chrome and Microsoft Edge. With Chrome or Edge installed,
no download is needed. Choose one with --browser chromium|chrome|msedge or A11Y_AGENT_KIT_BROWSER (the flag wins).
With --install, scan and init download Chromium if no browser is found, or if the one found does not start. In a
terminal, scan also offers the download when none is found. A Chrome or Edge you chose is never replaced.

Audit records (JSON on stdout):
  audit manifest.json [--browser NAME] [--summary]
  audit-agent manifest.json [--browser NAME]
  audit-live manifest.json [--browser NAME] [--summary]
  audit-checkpoint-read checkpoint.json
  audit-submit-checkpoint audit.json checkpoint.json
  audit-submit audit.json findings.json [--summary]
  audit-review proposal.json adjudication.json [--out NEW_REVIEW.json] [--summary]
  audit-check report.json [--summary]
  audit-report REPORT.json [--out report.html] [--screenshots] [--bounded --out NEW_DIRECTORY]
  audit-inventory REPORT_PATH [DISPOSITIONS_PATH] [--limit 1..200] [--cursor TOKEN] [--write]

Legacy evidence commands:
  analyze manifest.json [--summary] | verify baseline.json [--summary] | check report.json [--summary]

Run "a11y-agent-kit <command> --help" for one command. "a11y-agent-kit --version" prints the version.
Docs: https://github.com/szboynono/a11y-agent-kit#readme
`;

/** Short plain usage for a run with no command: stderr, exit 1. */
export const SHORT_USAGE = `Usage: a11y-agent-kit <command> [options]
Try "a11y-agent-kit scan <url> --html" for a quick check, or "a11y-agent-kit init" to set up your coding agent.
Run "a11y-agent-kit --help" for all commands.
`;

const usage = (line, ...text) => `Usage: a11y-agent-kit ${line}\n\n${text.join('\n')}\n`;
const BROWSER_HELP = 'The browser is the first installed of Playwright Chromium, Google Chrome and Microsoft Edge (no download needed with\n' +
  'Chrome or Edge). --browser chromium|chrome|msedge or A11Y_AGENT_KIT_BROWSER chooses one; the flag wins.';
const JSON_OUT = 'Prints one JSON document on stdout; parse it even on a nonzero exit.';

/** `a11y-agent-kit <command> --help`. `scan` has its own help in scan.js. */
export const COMMAND_HELP = Object.freeze({
  init: usage('init [URL] [--manifest PATH] [--mcp-source PATH] [--client claude|cursor|codex] [--browser NAME] [--force] [--write] [--install]',
    'Set up the current project for your coding agent: write evidence/audit-manifest.json, check the browser,',
    'print (or with --write, create) the MCP server entries for Claude Code, Cursor and Codex, and print a prompt.',
    'URL defaults to http://127.0.0.1:3000/. --force replaces an existing manifest.',
    '--install downloads Chromium if no browser is found, or if the one found does not start; never in place of a Chrome or Edge you chose.',
    BROWSER_HELP,
    '--client (repeatable or comma-separated) limits the MCP entries to those hosts; with --write it also adds the entry to',
    'an existing settings file of a chosen host, keeping its other entries, and never replaces a different a11y-agent-kit entry.',
    'Exit 0 when everything is ready, 1 when something still needs attention.'),
  serve: usage('serve [--browser NAME] [--legacy-tools]',
    'Start the MCP server on stdio. Your agent host runs this from its MCP settings.',
    BROWSER_HELP,
    '--legacy-tools also lists the three legacy tools (a11y_analyze, a11y_verify, a11y_check_evidence).'),
  audit: usage('audit manifest.json [--browser NAME] [--summary]',
    'Run the fixed batch collection described by the manifest and save it under evidence/.',
    BROWSER_HELP,
    `${JSON_OUT} --summary leaves out the retained records. Exit 1 for a partial, error or expired result.`),
  'audit-agent': usage('audit-agent manifest.json [--browser NAME]',
    'Start one persistent JSONL session for an agent: one request per stdin line, one response per stdout line.',
    BROWSER_HELP,
    'Exit 0 only after an explicit successful submission.'),
  'audit-live': usage('audit-live manifest.json [--browser NAME] [--summary]',
    'Run an interactive JSONL collection session on stdin and stdout.',
    BROWSER_HELP,
    `${JSON_OUT} Exit 1 for a partial or error result.`),
  'audit-checkpoint-read': usage('audit-checkpoint-read checkpoint.json',
    'Read a saved draft checkpoint and print its run, digest and finding count.',
    `${JSON_OUT} Exit 1 by design: a draft still needs review.`),
  'audit-submit-checkpoint': usage('audit-submit-checkpoint audit.json checkpoint.json',
    'Submit a saved draft checkpoint as a proposal for review.',
    `${JSON_OUT} Exit 1 by design: a submitted proposal needs review.`),
  'audit-submit': usage('audit-submit audit.json findings.json [--summary]',
    'Submit findings for a collection as a proposal for review.',
    `${JSON_OUT} Exit 1 by design: a submitted proposal needs review.`),
  'audit-review': usage('audit-review proposal.json adjudication.json [--out NEW_REVIEW.json] [--summary]',
    'Record a separate reviewer\'s decisions on a proposal.',
    `${JSON_OUT} Exit 2 for a partial review, 1 for an error.`),
  'audit-check': usage('audit-check report.json [--summary]',
    'Check a collection, proposal or review: intact evidence and unchanged source.',
    `${JSON_OUT} Exit 1 for needs_review, expired or error.`),
  'audit-report': usage('audit-report REPORT.json [--out report.html] [--screenshots] [--bounded --out NEW_DIRECTORY]',
    'Render a checkpoint, proposal or reviewed report as local HTML; a raw collection renders as an unreviewed automated scan',
    '(its file name must contain "unreviewed"). --screenshots embeds page pixels; --bounded writes a paged directory.'),
  'audit-inventory': usage('audit-inventory REPORT_PATH [DISPOSITIONS_PATH] [--limit 1..200] [--cursor TOKEN] [--write]',
    'List the observations of a report page by page, with optional dispositions.',
    JSON_OUT),
  analyze: usage('analyze manifest.json [--summary]',
    'Legacy evidence workflow: collect a baseline for button-name, label and aria-valid-attr.', JSON_OUT),
  verify: usage('verify baseline.json [--summary]',
    'Legacy evidence workflow: re-run the checks of a baseline after a fix.', JSON_OUT),
  check: usage('check report.json [--summary]',
    'Legacy evidence workflow: check a saved verification report. (For a URL, use scan.)', JSON_OUT),
});
