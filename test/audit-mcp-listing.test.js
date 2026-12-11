import test from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/server';
import { registerAuditTools } from '../src/audit/mcp.js';
import { AUDIT_PLAYBOOK_TEXT, AUDIT_EVIDENCE_GUIDANCE, AUDIT_SERVER_INSTRUCTIONS, auditAgentRequestSchema } from '../src/audit/agent.js';
import { projectAuditRecord } from '../src/audit/projection.js';

async function listing(runtimeProfile) {
  const server = new McpServer({ name: 'static-listing-contract', version: '1' });
  let opened = 0;
  registerAuditTools(server, { runtimeProfile, openAgent: () => { opened++; assert.fail('Listing must not open an audit session.'); } });
  // Exercise production registration and the SDK's own JSON-schema conversion,
  // without a transport, initialization or a browser-backed audit session.
  const result = await server.server._requestHandlers.get('tools/list')({ method: 'tools/list', params: {} }, {});
  assert.equal(opened, 0);
  assert.equal(server.server._transport, undefined);
  return result.tools;
}
const variants = tool => tool.inputSchema.properties.request.oneOf ?? tool.inputSchema.properties.request.anyOf;

test('production default MCP listing fits the existing request budget and description contracts', async () => {
  const tools = await listing();
  assert.deepEqual(tools.map(tool => tool.name), ['a11y_audit_start', 'a11y_audit_request', 'a11y_audit_close']);
  const request = tools.find(tool => tool.name === 'a11y_audit_request');
  assert.ok(JSON.stringify(request).length < 12_000, `request tool listing is ${JSON.stringify(request).length} characters`);
  assert.match(request.description, /MCP text cap is 20,000 UTF-8 bytes\./);
  for (const name of ['a11y_audit_start', 'a11y_audit_request']) {
    const description = tools.find(tool => tool.name === name).description;
    assert.match(description, /Playbook: 1\. a11y_audit_start already ran snapshot \+ axe/);
    assert.match(description, /re-scan with axe after each new state or page/);
    assert.match(description, /before writing findings there; axe sees only what is rendered/);
    assert.match(description, /adoptAxe:'all'/);
    assert.match(description, /what axe cannot find/);
    assert.match(description, /view:'guide'/);
    assert.ok(description.split(/\s+/).length <= 130);
  }
  assert.match(AUDIT_SERVER_INSTRUCTIONS, /Playbook: 1\. a11y_audit_start already ran .*what axe cannot find.*stopping after a few probes/);
});

test('production listing keeps evidence guidance reachable and proposal shapes distinct', async () => {
  const request = (await listing()).find(tool => tool.name === 'a11y_audit_request');
  assert.ok(AUDIT_PLAYBOOK_TEXT.split(/\s+/).length <= 120);
  assert.match(AUDIT_PLAYBOOK_TEXT, /inspect_many/);
  assert.ok(AUDIT_EVIDENCE_GUIDANCE.split(/\s+/).length <= 300);
  assert.ok(AUDIT_EVIDENCE_GUIDANCE.includes('exactly consecutive inspect -> click -> wait_for'));
  assert.ok(AUDIT_EVIDENCE_GUIDANCE.includes('not business terminality'));
  assert.equal(JSON.stringify(request).includes('exactly consecutive'), false);
  for (const operation of ['step', 'checkpoint', 'submit']) {
    const branch = variants(request).find(value => value.properties.tool.const === operation);
    assert.match(branch.description ?? JSON.stringify(branch), /view:'guide'/);
    if (operation !== 'step') {
      const description = branch.properties.proposal.description;
      assert.ok(description.includes('proposal.findings:[{id,title,criterionId,target:{evidenceId,nodeId},evidenceIds,observation,reason,applicability,exceptions,scope,method?}]'));
      assert.match(description, /draftFinding/);
      assert.match(description, /host's findings tool only/);
      assert.match(description, /adoptAxe/);
    }
  }
});

test('actual SDK listing preserves default caps, strict request variants and readiness defaults', async () => {
  const tools = await listing(), start = tools.find(tool => tool.name === 'a11y_audit_start');
  assert.deepEqual(start.inputSchema.properties.manifest.properties.maxToolCalls, { type: 'integer', minimum: 1, maximum: 60, default: 60 });
  const request = tools.find(tool => tool.name === 'a11y_audit_request');
  assert.equal(request.inputSchema.additionalProperties, false);
  assert.deepEqual(request.inputSchema.properties.imageOutput.enum, ['path', 'inline']);
  assert.deepEqual(variants(request).map(value => value.properties.tool.const), ['step', 'read', 'inventory', 'view', 'checkpoint', 'submit']);
  for (const input of [{ tool: 'checkpoint', proposal: null }, { tool: 'submit' },
    { tool: 'submit', proposal: { arbitrary: true } }, { tool: 'step', actions: [{ action: 'snapshot' }] }]) {
    assert.deepEqual(auditAgentRequestSchema.parse(input), input);
  }
  assert.equal(auditAgentRequestSchema.safeParse({ tool: 'submit', extra: true }).success, false);
  assert.equal(auditAgentRequestSchema.parse({ tool: 'step', actions: [{ action: 'wait_for', selector: '#observed', condition: 'attached' }] }).actions[0].timeoutMs, 3000);
});

// Every object schema in a listing, so a field with a default can be checked against its parent's required list.
function* objectSchemas(schema) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.type === 'object' && schema.properties) {
    yield schema;
    for (const property of Object.values(schema.properties)) yield* objectSchemas(property);
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties') continue;
    if (Array.isArray(value)) for (const item of value) yield* objectSchemas(item);
    else if (value && typeof value === 'object') yield* objectSchemas(value);
  }
}

test('the advertised input schemas require only fields a caller must send', async () => {
  const tools = await listing(), start = tools.find(tool => tool.name === 'a11y_audit_start');
  // init writes, and the skill sends, a two-field manifest.
  assert.deepEqual(start.inputSchema.properties.manifest.required, ['projectRoot', 'url']);
  for (const tool of tools) {
    for (const object of objectSchemas(tool.inputSchema)) {
      const defaulted = (object.required ?? []).filter(key => Object.hasOwn(object.properties[key] ?? {}, 'default'));
      assert.deepEqual(defaulted, [], `${tool.name} lists fields with defaults as required`);
    }
  }
  const request = tools.find(tool => tool.name === 'a11y_audit_request');
  const step = variants(request).find(value => value.properties.tool.const === 'step');
  const waitFor = [...objectSchemas(step)].filter(value => value.properties.action?.const === 'wait_for');
  assert.equal(waitFor.length, 3, 'one wait_for schema per condition kind');
  for (const variant of waitFor) {
    assert.equal(variant.properties.timeoutMs.default, 3000);
    assert.equal(variant.required.includes('timeoutMs'), false);
    assert.ok(['action', 'selector', 'condition'].every(key => variant.required.includes(key)));
  }
});

test('actual SDK trusted-profile listing retains the explicit shared-ledger contract', async () => {
  const unused = () => assert.fail('Listing must not invoke runtime operations.');
  const profile = { name: 'axe-gap-v2', version: 1, maxToolCalls: 180, explorationSeconds: 600,
    maxRequestBytes: 1048576, compactNativeReceipt: true, liveSelectorProbe: false, startedAt: 1, deadline: 600001,
    now: () => 1, reserveActions: unused, runCall: unused, validateProposal: unused, prepareSubmission: unused, budget: unused };
  const tools = await listing(profile), start = tools.find(tool => tool.name === 'a11y_audit_start');
  assert.equal(start.inputSchema.properties.manifest.properties.maxToolCalls.const, 180);
  assert.equal(start.inputSchema.properties.manifest.properties.maxToolCalls.default, 180);
  const request = tools.find(tool => tool.name === 'a11y_audit_request'), schema = JSON.stringify(request.inputSchema);
  assert.match(schema, /inspect_many requires explicit selectors/);
  assert.match(schema, /receipt query costs a call/);
  assert.match(schema, /selector-only hover\/focus each cost one shared action/);
  assert.match(request.description, /Shared ledger budget is authoritative/);
});

test('MCP text stays within 20,000 UTF-8 bytes while paging a Unicode field', async () => {
  const handlers = new Map();
  const server = { registerTool: (name, _schema, handler) => handlers.set(name, handler), close: async () => {}, server: {} };
  const visibleText = '\u03b1\u{1f600}"\\'.repeat(2600);
  const record = { runId: 'unicode-run', evidenceId: 'ev-0001', action: 'snapshot', success: true, result: { visibleText } };
  const original = JSON.stringify(visibleText);
  assert.ok(original.length < 20_000 && Buffer.byteLength(original, 'utf8') > 20_000);
  registerAuditTools(server, { openAgent: async (_manifest, { textLimit }) => ({
    runId: record.runId, budget: () => ({}),
    request: async ({ evidenceId, options }) => {
      assert.equal(evidenceId, record.evidenceId);
      return projectAuditRecord(record, { ...options, runId: record.runId }, { textLimit });
    },
  }) });
  const start = await handlers.get('a11y_audit_start')({ manifest: { projectRoot: '/', url: 'http://localhost/', startupAxe: false } });
  assert.equal(start.isError, false);

  let options = { view: 'field', field: '/result/visibleText' }, reconstructed = '', pages = 0;
  do {
    const { content: [{ type, text }], structuredContent, isError } = await handlers.get('a11y_audit_request')({
      runId: start.structuredContent.runId, request: { tool: 'read', evidenceId: record.evidenceId, options },
    });
    assert.equal(type, 'text');
    const bytes = Buffer.byteLength(text, 'utf8');
    assert.ok(bytes <= 20_000, `${bytes} UTF-8 bytes`);
    const page = JSON.parse(text);
    assert.equal(isError, false, page.error?.code);
    const { open, close } = page.untrustedContent;
    assert.deepEqual(page.untrustedFields, ['/data']);
    assert.deepEqual(page, { ...structuredContent, data: `${open}${structuredContent.data}${close}` });
    assert.equal(page.identity.evidenceId, record.evidenceId);
    assert.equal(page.offset, reconstructed.length);
    assert.ok(structuredContent.data.length > 0 && structuredContent.data.isWellFormed());
    reconstructed += structuredContent.data;
    assert.equal(page.nextOffset, reconstructed.length);
    options = page.pagination.next;
    assert.equal(page.pagination.complete, options === null);
    assert.ok(++pages <= 4, 'the cursor must advance through the synthetic field');
  } while (options);
  assert.ok(pages > 1);
  assert.equal(JSON.parse(reconstructed), visibleText);
});

test('trusted MCP charges every attempt and admits only one run after submit and close', async () => {
  const handlers = new Map(), attempted = [], reserved = [];
  const server = { registerTool: (name, _schema, handler) => handlers.set(name, handler), close: async () => {}, server: {} };
  let openings = 0;
  const agent = { runId: 'trusted-run', status: 'open', budget: () => ({}), close: async () => ({ success: true }),
    request: async () => { agent.status = 'submitted'; return { success: true }; } };
  const unused = () => assert.fail('The injected agent owns proposal operations.');
  const profile = { name: 'axe-gap-v2', version: 1, maxToolCalls: 180, explorationSeconds: 600,
    maxRequestBytes: 1048576, compactNativeReceipt: true, liveSelectorProbe: false, startedAt: 1, deadline: 600001,
    now: () => 1, reserveActions: async count => { reserved.push(count); },
    runCall: async (name, _raw, execute) => { attempted.push(name); return execute(); },
    validateProposal: unused, prepareSubmission: unused, budget: () => ({ authority: 'shared-ledger', calls: attempted.length }) };
  registerAuditTools(server, { runtimeProfile: profile, openAgent: async () => {
    if (++openings === 1) throw new Error('Opening failed');
    return agent;
  } });
  const call = async (name, value) => (await handlers.get(`a11y_audit_${name}`)(value)).structuredContent;
  const args = { manifest: { projectRoot: '/', url: 'http://localhost/', startupAxe: false } };
  assert.equal((await call('start', args)).success, false);
  const started = await call('start', args);
  assert.equal(started.success, true);
  assert.deepEqual(started.budget, { authority: 'shared-ledger', calls: 2 });
  assert.equal((await call('request', { runId: started.runId, request: { tool: 'submit' } })).success, true);
  assert.equal((await call('start', args)).error.code, 'AUDIT_SESSION_ALREADY_STARTED');
  assert.equal((await call('close', { runId: started.runId })).success, true);
  assert.equal((await call('start', args)).error.code, 'AUDIT_SESSION_ALREADY_STARTED');
  assert.equal(openings, 2);
  assert.deepEqual(reserved, [1, 1]);
  assert.deepEqual(attempted, ['start', 'start', 'request', 'start', 'close', 'start'].map(name => `a11y_audit_${name}`));
});
