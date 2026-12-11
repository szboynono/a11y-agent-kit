import { registerAuditTools } from './audit/mcp.js';
import { parseMcpReviewerName } from './audit/mcp-review.js';
import { AuditStdioTransport } from './audit/mcp-stdio.js';
import { AUDIT_SERVER_INSTRUCTIONS } from './audit/agent.js';
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { analyze, verify, checkEvidence } from './index.js';
import { manifestSchema, baselineInputSchema, evidenceInputSchema } from './schema.js';
import { errorRecord } from './evidence.js';
import packageJson from '../package.json' with { type: 'json' };

async function toolResult(action) {
  try {
    const result = await action();
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
      isError: ['error', 'failed', 'needs_review', 'expired'].includes(result.status),
    };
  } catch (error) {
    const result = { status: 'error', errors: [errorRecord(error)] };
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: true };
  }
}

const LEGACY_TOOL_NAMES = new Set(['a11y_analyze', 'a11y_verify', 'a11y_check_evidence']);

function legacyToolHint(name) {
  return `Tool ${name} not found: it is a legacy tool from published 0.1.2, and this server was started without legacy tools. ` +
    `To keep using ${name}, restart the server with \`serve --legacy-tools\` (SDK: \`serve({ legacyTools: true })\`). ` +
    'For new audits, use a11y_audit_start, a11y_audit_request and a11y_audit_close instead. ' +
    'See "Migrate from published 0.1.2" in examples/byoa-audit.md.';
}

// Only for servers without legacy tools: McpServer installs its single tools/call handler through the public
// Server.setRequestHandler when the first tool is registered. Pass that handler through unchanged except for a
// pre-check that answers a call naming a legacy tool with the migration hint, using the same InvalidParams code
// as the SDK's own "not found" error. Every other call reaches the SDK handler, which the SDK still wraps once.
function registerWithLegacyToolHint(server, register) {
  const lowLevel = server.server;
  const setRequestHandler = lowLevel.setRequestHandler;
  lowLevel.setRequestHandler = (method, handler, ...rest) => setRequestHandler.call(lowLevel, method,
    method === 'tools/call' && typeof handler === 'function' ? (request, ctx) => {
      if (LEGACY_TOOL_NAMES.has(request.params?.name)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, legacyToolHint(request.params.name));
      return handler(request, ctx);
    } : handler, ...rest);
  try {
    register();
  } finally {
    delete lowLevel.setRequestHandler;
  }
}

function buildServer({ legacyTools, ...auditOptions }) {
  const server = new McpServer({ name: 'a11y-agent-kit', version: packageJson.version }, { instructions: AUDIT_SERVER_INSTRUCTIONS });
  if (legacyTools === true) {
    server.registerTool('a11y_analyze', {
      description: 'Replay declared states and CSS assertions, scan three supported axe rules, and save a frozen baseline under projectRoot/evidence. URL/source binding is caller-declared.',
      inputSchema: manifestSchema,
    }, manifest => toolResult(() => analyze(manifest)));
    server.registerTool('a11y_verify', {
      description: 'Re-run the complete frozen analyze baseline. Accepts only its path; no rule, state, assertion, or URL overrides. Errors, incomplete checks, and missing assertions cannot pass.',
      inputSchema: baselineInputSchema,
    }, ({ baselinePath }) => toolResult(() => verify(baselinePath)));
    server.registerTool('a11y_check_evidence', {
      description: 'Check report integrity and compare current source contents, including uncommitted and untracked files, with the report fingerprint.',
      inputSchema: evidenceInputSchema,
    }, ({ reportPath }) => toolResult(() => checkEvidence(reportPath)));
  }
  if (legacyTools === true) registerAuditTools(server, auditOptions);
  else registerWithLegacyToolHint(server, () => registerAuditTools(server, auditOptions));
  return server;
}

export function createServer() {
  return buildServer({ legacyTools: true });
}

export function serve({ openAgent, legacyTools = false } = {}) {
  const transport = new AuditStdioTransport();
  const stdioReview = { reviewerName: parseMcpReviewerName(process.env.A11Y_MCP_REVIEWER), transport };
  const servers = new Set();
  const handle = serveStdio(() => { const server = buildServer({ openAgent, stdioReview, legacyTools }); servers.add(server); return server; }, { transport, onerror: error => process.stderr.write(`${JSON.stringify(errorRecord(error, 'mcp'))}\n`) });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
    await Promise.allSettled([...servers].map(server => server.closeAudit({ reason: 'interrupted', signal })));
    await Promise.allSettled([...servers].map(server => server.close()));
    await handle.close();
    process.exitCode = signal === 'SIGTERM' ? 143 : 130;
    process.stdin.pause();
  });
  return handle;
}
