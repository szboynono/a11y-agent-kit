import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from 'a11y-agent-kit/server';
import { mcpTransport } from './mcp-transport.js';
import { fixture, html } from './helpers.js';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);

async function cli(...args) {
  try {
    const result = await exec(process.execPath, [cliPath, ...args], { maxBuffer: 10 * 1024 * 1024 });
    return { code: 0, ...result, data: JSON.parse(result.stdout) };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr, data: JSON.parse(error.stdout) };
  }
}

test('CLI emits JSON, persists baselines, and uses nonzero failure exits', async t => {
  const app = await fixture(t, html({ broken: true }));
  const manifestPath = path.join(app.projectRoot, 'manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify(app.manifest));
  const baseline = await cli('analyze', manifestPath);
  assert.equal(baseline.code, 1);
  assert.equal(baseline.data.status, 'failed');
  assert.equal(baseline.stderr, '');
  assert.equal((await cli('check', baseline.data.reportPath)).code, 0);
  const failed = await cli('verify', baseline.data.reportPath);
  assert.equal(failed.code, 1);
  assert.equal(failed.data.status, 'failed');
  await app.write(html());
  assert.equal((await cli('check', baseline.data.reportPath)).code, 1);
  const repaired = await cli('verify', baseline.data.reportPath);
  assert.equal(repaired.code, 0);
  assert.equal(repaired.data.status, 'passed');
  assert.equal((await cli('check', repaired.data.reportPath)).data.status, 'current');
  assert.equal((await cli('verify', baseline.data.reportPath, '--rules', 'label')).data.status, 'error');
  const invalidPath = path.join(app.projectRoot, 'invalid.json');
  await fs.writeFile(invalidPath, '{ invalid JSON');
  const invalid = await cli('analyze', invalidPath);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.data.status, 'error');
});

test('stdio adds the original SDK legacy tools only with the explicit flag', async t => {
  const auditNames = ['a11y_audit_start', 'a11y_audit_request', 'a11y_audit_close', 'a11y_audit_review', 'a11y_audit_report'];
  const legacyNames = ['a11y_analyze', 'a11y_verify', 'a11y_check_evidence'];
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const sdk = createServer();
  const sdkClient = new Client({ name: 'a11y-agent-kit-test', version: '1.0.0' }, { capabilities: {} });
  t.after(async () => { await sdkClient.close(); await sdk.close(); });
  await sdk.connect(serverTransport);
  await sdkClient.connect(clientTransport, { mode: 'auto' });
  const { tools: sdkTools } = await sdkClient.listTools();
  assert.deepEqual(sdkTools.map(tool => tool.name), [...legacyNames, ...auditNames.slice(0, 3)]);

  const list = async args => {
    const transport = mcpTransport({ command: process.execPath, args: [cliPath, 'serve', ...args], stderr: 'pipe' });
    const client = new Client({ name: 'a11y-agent-kit-test', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport, { mode: 'auto' });
      const { tools } = await client.listTools();
      for (const name of legacyNames) {
        const call = client.callTool({ name, arguments: {} });
        if (args.length) {
          const result = await call;
          assert.equal(result.isError, true);
          assert.match(result.content[0].text, /Input validation error/);
        } else {
          await assert.rejects(call, { code: -32602, message: new RegExp(`Tool ${name} not found`) });
        }
      }
      return tools;
    } finally {
      await client.close();
    }
  };
  const bare = await list([]);
  const optedIn = await list(['--legacy-tools']);
  assert.deepEqual(bare.map(tool => tool.name), auditNames);
  const legacyOnWire = JSON.parse(JSON.stringify(sdkTools.slice(0, legacyNames.length)));
  assert.deepEqual(optedIn, [...legacyOnWire, ...bare]);
});

test('stdio without the flag answers a legacy tool call with a migration hint and leaves other calls alone', async t => {
  const auditNames = ['a11y_audit_start', 'a11y_audit_request', 'a11y_audit_close', 'a11y_audit_review', 'a11y_audit_report'];
  const transport = mcpTransport({ command: process.execPath, args: [cliPath, 'serve'], stderr: 'pipe' });
  const client = new Client({ name: 'a11y-agent-kit-test', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(transport, { mode: 'auto' });
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), auditNames);
  for (const name of ['a11y_analyze', 'a11y_verify', 'a11y_check_evidence']) {
    const error = await client.callTool({ name, arguments: {} }).then(() => assert.fail(`${name} must be rejected`), error => error);
    assert.equal(error.code, -32602);
    assert.match(error.message, new RegExp(`^Tool ${name} not found: it is a legacy tool from published 0\\.1\\.2`));
    assert.ok(error.message.includes(`To keep using ${name}, restart the server with \`serve --legacy-tools\``), error.message);
    assert.ok(error.message.includes('(SDK: `serve({ legacyTools: true })`)'), error.message);
    assert.ok(error.message.includes('use a11y_audit_start, a11y_audit_request and a11y_audit_close instead'), error.message);
    assert.ok(error.message.includes('See "Migrate from published 0.1.2" in examples/byoa-audit.md.'), error.message);
  }
  // The hint quotes a section title; keep that heading in the shipped guide.
  const guide = await fs.readFile(fileURLToPath(new URL('../examples/byoa-audit.md', import.meta.url)), 'utf8');
  assert.match(guide, /^### Migrate from published 0\.1\.2$/m);
  const unknown = await client.callTool({ name: 'a11y_unknown_tool', arguments: {} }).then(() => assert.fail('unknown tool must be rejected'), error => error);
  assert.equal(unknown.code, -32602);
  assert.equal(unknown.message, 'Tool a11y_unknown_tool not found');
  assert.doesNotMatch(unknown.message, /legacy|serve|0\.1\.2/);
  const current = await client.callTool({ name: 'a11y_audit_close', arguments: {} });
  assert.equal(current.isError, true);
  assert.equal(JSON.parse(current.content[0].text).error.code, 'INVALID_AUDIT_MCP_INPUT');
});

test('CLI rejects extra or malformed serve arguments as usage errors', async () => {
  for (const args of [['--unknown'], ['--legacy-tools=true'], ['--legacy-tools', '--legacy-tools'], ['--legacy-tools', 'extra']]) {
    const invalid = await cli('serve', ...args);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.stderr, '');
    assert.deepEqual(invalid.data, { status: 'error', errors: [{ code: 'USAGE', message: 'Usage: a11y-agent-kit serve [--browser chromium|chrome|msedge] [--legacy-tools]' }] });
  }
});

test('official MCP v2 client performs the three opted-in legacy calls', async t => {
  const app = await fixture(t, html({ broken: true }));
  const transport = mcpTransport({ command: process.execPath, args: [cliPath, 'serve', '--legacy-tools'], stderr: 'pipe' });
  let stderr = '';
  transport.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const client = new Client({ name: 'a11y-agent-kit-test', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(transport, { mode: 'auto' });
  assert.equal(client.getServerVersion().name, 'a11y-agent-kit');
  const scanned = await client.callTool({ name: 'a11y_analyze', arguments: app.manifest });
  assert.equal(scanned.isError, true);
  const baseline = scanned.structuredContent;
  assert.equal(baseline.status, 'failed');
  assert.deepEqual(JSON.parse(scanned.content[0].text), baseline);
  const checked = await client.callTool({ name: 'a11y_check_evidence', arguments: { reportPath: baseline.reportPath } });
  assert.equal(checked.structuredContent.status, 'current');
  await app.write(html());
  const result = await client.callTool({ name: 'a11y_verify', arguments: { baselinePath: baseline.reportPath } });
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.status, 'passed');
  const rejected = await client.callTool({ name: 'a11y_verify', arguments: { baselinePath: baseline.reportPath, rules: ['label'] } });
  assert.equal(rejected.isError, true);
  const invalid = await client.callTool({ name: 'a11y_analyze', arguments: { ...app.manifest, rules: ['color-contrast'] } });
  assert.equal(invalid.isError, true);
  assert.equal(stderr, '', 'stdout must remain protocol-only and normal operation should be quiet');
});
