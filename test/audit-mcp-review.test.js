import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { digest } from '../src/evidence.js';
import { checkAudit } from '../src/audit/review.js';
import { AuditStdioTransport } from '../src/audit/mcp-stdio.js';
import { fixture as localSite } from './helpers.js';
import { mcpTransport } from './mcp-transport.js';

const reviewerName = 'Synthetic reviewer';
const unknownDigest = `sha256:${'0'.repeat(64)}`;
const foreignRun = '1d21a15a-5fa6-4c07-b3cc-0cfadef97107';
const url = 'http://localhost/private-fixture-page';
const checks = { evidenceSupport: 'supported', criterionMapping: 'supported', scope: 'supported', prerequisites: 'supported' };

// Exercise real stdio, agent, live session and artifact storage with synthetic browser observations.
const fixture = `
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { serve } from './src/server.js';
import { openAuditAgent } from './src/audit/agent.js';
import { submitAudit } from './src/audit/review.js';
import { digest } from './src/evidence.js';

const pauseAt = process.env.AUDIT_FIXTURE_PAUSE;
const mark = name => process.stderr.write(name + '\\n');
async function pause() {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const released = Promise.race([once(process, 'SIGUSR2', options), once(process.stdin, 'end', options)]);
  mark('candidate-ready');
  try { await released; } finally { controller.abort(); }
}

serve({ openAgent: async (manifest, options) => {
  let offset = 0;
  const pausedStart = pauseAt === 'start' && manifest.url.endsWith('/deferred-start');
  const documentId = 'doc-' + randomUUID();
  const state = { documentId, stateId: digest(documentId), url: manifest.url, viewport: manifest.viewport };
  const nodes = Array.from({ length: 2 }, (_, i) => ({ nodeId: documentId + ':n00000' + (i + 1), documentId,
    tag: 'input', attributes: { id: 'private-selector-' + i, type: 'number' }, selector: '#private-selector-' + i,
    text: '', textTruncated: false, labelText: '', labelTextTruncated: false, attributesTruncated: [],
    rect: { x: 0, y: 30 * i, width: 200, height: 20 } }));
  const agent = await openAuditAgent(manifest, { ...options, now: () => Date.now() + offset,
    submitAudit: async (...args) => {
      const result = await submitAudit(...args);
      if (process.env.AUDIT_FIXTURE_LATE === '1') offset = 600_001;
      if (pauseAt === 'submit') await pause();
      return result;
    }, liveOptions: { createBrowser: () => ({
      axeTags: [], start: async () => ({}), close: async () => {
        if (pausedStart) mark('candidate-closed');
        return [];
      },
      dnsCheckReport: () => manifest.url.endsWith('/oversized-start') ? { detail: 'x'.repeat(20_000) } : null,
      execute: async ({ action }) => {
        assert.ok(['snapshot', 'screenshot'].includes(action));
        return { success: true, before: state, after: state, result: { nodes },
          ...(action === 'screenshot' ? { pngBytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1kAAAAASUVORK5CYII=', 'base64') } : {}) };
      },
    }) },
  });
  if (pausedStart) await pause();
  if (pauseAt !== 'submit') return agent;
  return { ...agent, get status() { return agent.status; }, request: async (...args) => {
    const result = await agent.request(...args);
    if (args[0].tool === 'submit') {
      assert.equal(result.success, true);
      mark('submit-succeeded');
    }
    return result;
  } };
} });`;

async function connect(t, { enabled = true, late = false, production = false, pause, mode = 'legacy' } = {}) {
  const client = new Client({ name: reviewerName, version: '1' }, { capabilities: {}, versionNegotiation: { mode } });
  const transport = mcpTransport({ command: process.execPath, args: production ? ['src/cli.js', 'serve'] : ['--input-type=module', '-e', fixture], stderr: 'pipe',
    env: { ...(enabled ? { A11Y_MCP_REVIEWER: reviewerName } : {}), ...(late ? { AUDIT_FIXTURE_LATE: '1' } : {}),
      ...(pause ? { AUDIT_FIXTURE_PAUSE: pause } : {}) } });
  let stderr = '';
  const marks = new Map(['candidate-ready', 'candidate-closed', 'submit-succeeded'].map(name => [name, Promise.withResolvers()]));
  let candidateCloses = 0;
  createInterface({ input: transport.stderr }).on('line', line => {
    if (pause && line === 'candidate-closed') candidateCloses++;
    if (pause && marks.has(line)) marks.get(line).resolve();
    else stderr += line + '\n';
  });
  let cancelledId;
  const replies = new Set();
  if (pause) {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => {
      if (message.method === 'notifications/cancelled') cancelledId = message.params.requestId;
      return send(message, options);
    };
    transport.onmessage = message => { if ('result' in message || 'error' in message) replies.add(message.id); };
  }
  t.after(() => client.close());
  await client.connect(transport);
  // Observe the real child exit, including after SDK-managed connection shutdown.
  const child = transport._process;
  assert.ok(child?.pid);
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  async function close() {
    await client.close();
    assert.deepEqual(await exit, { code: 0, signal: null });
    assert.equal(stderr, '');
  }
  t.after(close);
  const call = (name, args, options) => client.callTool({ name: `a11y_audit_${name}`, arguments: args }, options);
  return { client, close, call, value: async (name, args, options) => (await call(name, args, options)).structuredContent,
    mark: name => marks.get(name).promise, release: () => assert.equal(child.kill('SIGUSR2'), true),
    candidateCloses: () => candidateCloses,
    assertSuppressed: () => { assert.notEqual(cancelledId, undefined); assert.equal(replies.has(cancelledId), false); } };
}

async function project(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-review-')));
  const hosts = [];
  t.after(async () => {
    try { await Promise.all(hosts.map(host => host.close())); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  await fs.writeFile(path.join(root, 'index.html'), '<!doctype html><input type="number"><input type="number">');
  return { manifest: { projectRoot: root, url, startupAxe: false }, open: async options => {
    const host = await connect(t, options);
    hosts.push(host);
    return host;
  } };
}

async function collect(host, manifest, count = 2, auditor = 'Synthetic auditor') {
  const started = await host.value('start', { manifest });
  assert.equal(started.success, true, JSON.stringify(started));
  const request = (input, options) => host.value('request', { runId: started.runId, request: input }, options);
  const stepped = await request({ tool: 'step', actions: [{ action: 'snapshot' }, { action: 'screenshot' }] });
  assert.equal(stepped.success, true, JSON.stringify(stepped));
  const [evidenceId, pngId] = stepped.records.map(row => row.evidenceId);
  const original = await request({ tool: 'read', evidenceId, options: { view: 'field', field: '/result' } });
  assert.equal(original.success, true, JSON.stringify(original));
  const { nodes } = JSON.parse(original.data);
  const findings = Array.from({ length: count }, (_, i) => ({ id: `private-finding-${i + 1}`, title: 'Private finding title', criterionId: '4.1.2',
    target: { evidenceId, nodeId: nodes[i % nodes.length].nodeId }, evidenceIds: [evidenceId, pngId],
    method: 'dom', observation: 'Private DOM observation', reason: 'Private maker reason', applicability: 'Local fixture input.',
    exceptions: 'None for this input.', scope: 'Private scope note', counterevidence: ['Private counterevidence'], confidenceRationale: 'Private confidence rationale' }));
  const proposal = { auditor: { name: auditor }, findings };
  const draft = await request({ tool: 'checkpoint', proposal });
  assert.equal(draft.success, true, JSON.stringify(draft));
  return { ...started, draft, evidenceId, pngId, findings, proposal,
    submit: options => request({ tool: 'submit', checkpointDigest: draft.checkpoint.checkpointDigest }, options) };
}

const decisionFor = ({ id: findingId, target }) => ({ findingId, verdict: 'supported', checks, reason: 'Private reviewer rationale',
  directEvidence: { evidenceId: target.evidenceId, nodeIds: [target.nodeId], criterionClause: '4.1.2 requires a programmatically determinable name.',
    explanation: 'The retained same-state input has no naming attributes or associated label.' } });
const reviewArgs = (ack, decisions) => ({ runId: ack.runId, proposalDigest: ack.reportDigest, independentOfAuditor: true, decisions });
const reportArgs = (ack, reviewDigest) => ({ runId: ack.runId, proposalDigest: ack.reportDigest, reviewDigest });

async function treeBytes(directory) {
  const files = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  const snapshot = {};
  for (const file of files.filter(file => file.isFile())) {
    const filename = path.join(file.parentPath, file.name);
    snapshot[path.relative(directory, filename)] = createHash('sha256').update(await fs.readFile(filename)).digest('hex');
  }
  return snapshot;
}

async function refuse(host, tool, args, code, directory) {
  const before = await treeBytes(directory);
  const reply = await host.call(tool, args);
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.error.code, code, JSON.stringify(reply.structuredContent));
  assert.equal(reply.content.length, 1);
  assert.equal(reply.content[0].type, 'text');
  assert.deepEqual(Object.keys(reply.structuredContent).sort(), ['error', 'success', 'untrustedContent', 'untrustedFields']);
  assert.doesNotMatch(reply.content[0].text, /private-fixture|Private |ev-\d{4}|audit-(?:proposal|review)-[a-f0-9]/);
  assert.ok(!reply.content[0].text.includes(directory));
  assert.deepEqual(await treeBytes(directory), before);
}

function reportHtml(reply, args) {
  assert.equal(reply.isError, false, JSON.stringify(reply.structuredContent));
  const { content, structuredContent: summary } = reply;
  assert.equal(content.length, 2);
  assert.equal(content[1].type, 'resource');
  const { uri, mimeType, text } = content[1].resource;
  assert.equal(mimeType, 'text/html');
  assert.equal(uri, `a11y-audit://report/${args.runId}/${args.reviewDigest}?page=${args.page ?? 1}`);
  assert.equal(summary.uri, uri);
  assert.equal(summary.reviewDigest, args.reviewDigest);
  assert.ok(Buffer.byteLength(content[0].text) < 20_000);
  assert.equal(Buffer.byteLength(text), summary.bytes);
  assert.ok(summary.bytes < 500_000);
  assert.match(text, /<!doctype html>/);
  assert.match(text, /No success criterion was assessed as a whole/);
  assert.match(text, /Reviewer independence is declared and remains unverified/);
  assert.doesNotMatch(text, /named reviewer/);
  assert.doesNotMatch(text, /Private |private-|Synthetic (?:auditor|reviewer)|\.json|\.png|data:image|<img|<script|href="(?!#)/);
  return text;
}

test('stdio saves only explicit supported decisions and serves byte-stable exact revisions', { timeout: 20_000 }, async t => {
  const { manifest, open } = await project(t), host = await open();
  const run = await collect(host, manifest);
  const ack = await run.submit();
  assert.equal(ack.success, true, JSON.stringify(ack));
  assert.equal(ack.status, 'needs_review');
  const args = reviewArgs(ack, [decisionFor(run.findings[0])]);
  await refuse(host, 'review', { ...args, runId: foreignRun }, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await refuse(host, 'review', { ...args, proposalDigest: unknownDigest }, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await refuse(host, 'review', { ...args, reviewer: { name: reviewerName } }, 'INVALID_AUDIT_MCP_INPUT', run.directory);
  await refuse(host, 'review', { ...args, independentOfAuditor: false }, 'INVALID_AUDIT_MCP_INPUT', run.directory);
  await refuse(host, 'review', { ...args, out: path.join(run.directory, 'copy.json') }, 'INVALID_AUDIT_MCP_INPUT', run.directory);
  await refuse(host, 'review', { ...args, decisions: [args.decisions[0], args.decisions[0]] }, 'AUDIT_REVIEW_DENOMINATOR_MISMATCH', run.directory);
  await refuse(host, 'review', { ...args, decisions: [{ ...args.decisions[0], findingId: 'unknown' }] }, 'AUDIT_REVIEW_DENOMINATOR_MISMATCH', run.directory);

  const beforeReview = await treeBytes(run.directory);
  const review = await host.value('review', args);
  assert.equal(review.success, true, JSON.stringify(review));
  assert.equal(review.status, 'partial');
  assert.equal(review.conformanceStatus, 'not_assessed');
  assert.equal(review.wholeCriteriaAssessed, 0);
  assert.deepEqual(review.counts, { originalFindings: 2, confirmedFindings: 1, verificationQueue: 1, rejectedObservations: 0, collectedCandidates: 0 });
  assert.deepEqual(review.reviewProgress, { submittedDecisions: 1, unassessedFindings: 1 });
  assert.deepEqual(review.independence, { basis: 'reviewer-declaration', osVerified: false });
  const afterReview = await treeBytes(run.directory);
  const added = Object.keys(afterReview).filter(file => !(file in beforeReview));
  assert.equal(added.length, 1);
  assert.match(added[0], /^audit-review-.*\.json$/);
  assert.deepEqual(Object.fromEntries(Object.keys(beforeReview).map(file => [file, afterReview[file]])), beforeReview);
  const file = path.join(run.directory, added[0]);
  const checked = await checkAudit(file);
  assert.equal(checked.status, 'current');
  const saved = checked.report;
  assert.equal(saved.reportDigest, review.reviewDigest);
  assert.deepEqual(saved.sourceProposal, { reportPath: ack.proposalReportPath, reportDigest: ack.reportDigest });
  assert.deepEqual(saved.collection, { reportPath: ack.sourceAudit.reportPath, reportDigest: ack.sourceAudit.reportDigest });
  assert.equal(saved.reviewer.name, reviewerName);
  assert.equal(saved.reviewer.independentOfAuditor, true);
  assert.deepEqual(saved.decisions, args.decisions);
  assert.equal(saved.assessment.wholePage, 'not_assessed');
  assert.ok(saved.coverage.every(row => row.wholeCriterion === 'not_assessed'));

  const report = reportArgs(ack, review.reviewDigest);
  const html = reportHtml(await host.call('report', report), report);
  assert.match(html, /Partial review/);
  assert.match(html, /Confirmed/);
  assert.match(html, /Unassessed/);
  assert.ok(html.includes(run.evidenceId) && html.includes(run.pngId));
  assert.ok(!html.includes(manifest.projectRoot));
  assert.equal(reportHtml(await host.call('report', report), report), html);
  assert.deepEqual(await treeBytes(run.directory), afterReview);
  await refuse(host, 'report', { ...report, reviewDigest: unknownDigest }, 'AUDIT_REVIEW_NOT_AUTHORIZED', run.directory);
  await refuse(host, 'report', { ...report, runId: foreignRun }, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await refuse(host, 'report', { ...report, page: 2 }, 'AUDIT_REPORT_PAGE_OUT_OF_RANGE', run.directory);
  for (const extra of [{ reportPath: file }, { output: file }, { evidenceId: run.evidenceId }, { selector: 'input' }, { uri: 'file:record' }]) {
    await refuse(host, 'report', { ...report, ...extra }, 'INVALID_AUDIT_MCP_INPUT', run.directory);
  }

  // Hash-consistent replacement must fail the saved receipt before resolving its substituted reference.
  const bytes = await fs.readFile(file);
  const { reportDigest, ...substitute } = saved;
  substitute.sourceProposal = { reportPath: path.join(run.directory, 'missing.json'), reportDigest: unknownDigest };
  await fs.writeFile(file, JSON.stringify({ ...substitute, reportDigest: digest(substitute) }));
  await refuse(host, 'report', report, 'AUDIT_DOCUMENT_BINDING_MISMATCH', run.directory);
  await fs.writeFile(file, bytes);

  const proposalBytes = await fs.readFile(ack.proposalReportPath);
  const { reportDigest: proposalDigest, ...substituteProposal } = JSON.parse(proposalBytes);
  substituteProposal.collection = { reportPath: path.join(run.directory, 'missing.json'), reportDigest: unknownDigest };
  await fs.writeFile(ack.proposalReportPath, JSON.stringify({ ...substituteProposal, reportDigest: digest(substituteProposal) }));
  await refuse(host, 'review', args, 'AUDIT_DOCUMENT_BINDING_MISMATCH', run.directory);
  await refuse(host, 'report', report, 'AUDIT_DOCUMENT_BINDING_MISMATCH', run.directory);
  await fs.writeFile(ack.proposalReportPath, proposalBytes);

  const collectionPath = ack.sourceAudit.reportPath;
  const collectionBytes = await fs.readFile(collectionPath);
  const { reportDigest: collectionDigest, ...substituteCollection } = JSON.parse(collectionBytes);
  substituteCollection.records[0].json.path = path.join(run.directory, 'missing.json');
  await fs.writeFile(collectionPath, JSON.stringify({ ...substituteCollection, reportDigest: digest(substituteCollection) }));
  await refuse(host, 'review', args, 'AUDIT_DOCUMENT_BINDING_MISMATCH', run.directory);
  await refuse(host, 'report', report, 'AUDIT_DOCUMENT_BINDING_MISMATCH', run.directory);
  await fs.writeFile(collectionPath, collectionBytes);

  const checkpointPath = run.draft.checkpoint.checkpointPath;
  const checkpointBytes = await fs.readFile(checkpointPath);
  const { checkpointDigest, ...substituteCheckpoint } = JSON.parse(checkpointBytes);
  substituteCheckpoint.evidence[0].json.path = path.join(run.directory, 'missing.json');
  await fs.writeFile(checkpointPath, JSON.stringify({ ...substituteCheckpoint, checkpointDigest: digest(substituteCheckpoint) }));
  await refuse(host, 'review', args, 'AUDIT_CHECKPOINT_BINDING_MISMATCH', run.directory);
  await refuse(host, 'report', report, 'AUDIT_CHECKPOINT_BINDING_MISMATCH', run.directory);
  await fs.writeFile(checkpointPath, checkpointBytes);

  const evidence = path.join(run.directory, `${run.evidenceId}.json`);
  const original = await fs.readFile(evidence);
  await fs.appendFile(evidence, ' ');
  await refuse(host, 'review', args, 'AUDIT_ARTIFACT_INTEGRITY_MISMATCH', run.directory);
  await refuse(host, 'report', report, 'AUDIT_ARTIFACT_INTEGRITY_MISMATCH', run.directory);
  await fs.writeFile(evidence, original);

  const source = path.join(manifest.projectRoot, 'index.html');
  const originalSource = await fs.readFile(source);
  await fs.appendFile(source, '\n');
  await refuse(host, 'review', args, 'AUDIT_EXPIRED', manifest.projectRoot);
  await refuse(host, 'report', report, 'AUDIT_EXPIRED', manifest.projectRoot);
  await fs.writeFile(source, originalSource);

  // A well-formed citation that does not bind a retained target stays queued.
  const unsupported = { ...args.decisions[0], directEvidence: { ...args.decisions[0].directEvidence, nodeIds: ['unretained'] } };
  const nextReview = await host.value('review', { ...args, decisions: [unsupported] });
  assert.equal(nextReview.success, true);
  assert.equal(nextReview.counts.confirmedFindings, 0);
  assert.equal(nextReview.counts.verificationQueue, 2);
  assert.notEqual(nextReview.reviewDigest, review.reviewDigest);
  const next = reportArgs(ack, nextReview.reviewDigest);
  assert.match(reportHtml(await host.call('report', next), next), /Reviewer verdict: supported/);
  assert.equal(reportHtml(await host.call('report', report), report), html);
  const copied = (await fs.readdir(run.directory)).filter(name => /^audit-review-/.test(name) && name !== added[0]);
  assert.equal(copied.length, 1);
  await fs.copyFile(path.join(run.directory, copied[0]), file);
  await refuse(host, 'report', report, 'INVALID_AUDIT_DOCUMENT', run.directory);
  await fs.writeFile(file, bytes);

  const other = await open();
  await refuse(other, 'review', args, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await refuse(other, 'report', report, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await other.close();
  const failed = await host.value('start', { manifest: { ...manifest, projectRoot: path.join(manifest.projectRoot, 'missing') } });
  assert.equal(failed.success, false);
  assert.equal(reportHtml(await host.call('report', report), report), html);
  const oversized = await host.value('start', { manifest: { ...manifest, url: 'http://localhost/oversized-start' } });
  assert.equal(oversized.error.code, 'AUDIT_RESPONSE_TOO_LARGE');
  assert.equal(reportHtml(await host.call('report', report), report), html);
  const replacement = await collect(host, manifest, 2, reviewerName);
  assert.notEqual(replacement.runId, run.runId);
  await refuse(host, 'review', args, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await refuse(host, 'report', report, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  const replacementAck = await replacement.submit();
  assert.equal(replacementAck.success, true);
  await refuse(host, 'review', reviewArgs(replacementAck, [decisionFor(replacement.findings[0])]), 'AUDIT_REVIEW_NOT_INDEPENDENT', replacement.directory);
  assert.equal((await host.value('close', { runId: replacement.runId })).success, true);
  await host.close();
  const reconnected = await open();
  await refuse(reconnected, 'report', report, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  t.diagnostic(JSON.stringify({
    runId: run.runId, proposalDigest: ack.reportDigest, collectionDigest: ack.sourceAudit.reportDigest,
    reviewDigest: review.reviewDigest, reportSha256: createHash('sha256').update(html).digest('hex'),
    artifactSetDigest: digest(afterReview), counts: review.counts, reviewProgress: review.reviewProgress,
  }));
});

test('stdio denies drafts, close, disabled writes and saved proposals without a successful submit ACK', { timeout: 20_000 }, async t => {
  const { manifest, open } = await project(t), host = await open({ enabled: false });
  const run = await collect(host, manifest);
  const draftIdentity = { runId: run.runId, reportDigest: run.draft.checkpoint.checkpointDigest };
  const draftReview = reviewArgs(draftIdentity, [decisionFor(run.findings[0])]);
  await refuse(host, 'review', draftReview, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await refuse(host, 'report', reportArgs(draftIdentity, unknownDigest), 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  assert.equal((await host.value('close', { runId: run.runId })).success, true);
  await refuse(host, 'review', draftReview, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  const second = await collect(host, manifest), ack = await second.submit();
  assert.equal(ack.success, true, JSON.stringify(ack));
  const review = reviewArgs(ack, [decisionFor(second.findings[0])]);
  await refuse(host, 'review', review, 'AUDIT_MCP_REVIEW_DISABLED', second.directory);
  await refuse(host, 'report', reportArgs(ack, unknownDigest), 'AUDIT_REVIEW_NOT_AUTHORIZED', second.directory);
  assert.equal((await host.value('close', { runId: second.runId })).success, true);
  await refuse(host, 'review', review, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', second.directory);
  await host.close();

  const lateHost = await open({ late: true }), lateRun = await collect(lateHost, manifest);
  const late = await lateRun.submit();
  assert.equal(late.success, false);
  assert.equal(late.status, 'late_proposal');
  assert.ok((await fs.stat(late.retainedProposal.reportPath)).isFile());
  const retained = { runId: lateRun.runId, reportDigest: late.retainedProposal.reportDigest };
  await refuse(lateHost, 'review', reviewArgs(retained, [decisionFor(lateRun.findings[0])]), 'AUDIT_SUBMISSION_NOT_AUTHORIZED', lateRun.directory);
  await refuse(lateHost, 'report', reportArgs(retained, unknownDigest), 'AUDIT_SUBMISSION_NOT_AUTHORIZED', lateRun.directory);
});

test('without a configured reviewer, submit and the post-submit errors point to the local HTML render', { timeout: 30_000 }, async t => {
  const { manifest, open } = await project(t), host = await open({ enabled: false });
  const run = await collect(host, manifest), ack = await run.submit();
  assert.equal(ack.success, true, JSON.stringify(ack));
  const out = path.join(manifest.projectRoot, 'evidence', 'a11y-report.html');
  assert.deepEqual(ack.htmlReport?.args, ['audit-report', ack.proposalReportPath, '--out', out]);
  const quote = value => process.platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
  assert.match(ack.htmlReport.command, /^npx -y a11y-agent-kit@\d+\.\d+\.\d+ audit-report /);
  assert.ok(ack.htmlReport.command.endsWith(` audit-report ${quote(ack.proposalReportPath)} --out ${quote(out)}`), ack.htmlReport.command);
  assert.match(ack.htmlReport.note, /A11Y_MCP_REVIEWER/);

  const disabled = await host.value('review', reviewArgs(ack, [decisionFor(run.findings[0])]));
  assert.equal(disabled.error.code, 'AUDIT_MCP_REVIEW_DISABLED');
  assert.match(disabled.error.message, /A11Y_MCP_REVIEWER/);
  assert.match(disabled.error.message, /audit-report/);
  // A report call with no review digest names what it needs and the unreviewed fallback.
  const { reviewDigest: _omitted, ...unreviewed } = reportArgs(ack, unknownDigest);
  const missing = await host.value('report', unreviewed);
  assert.equal(missing.error.code, 'INVALID_AUDIT_MCP_INPUT');
  assert.match(missing.error.message, /reviewDigest/);
  assert.match(missing.error.message, /a11y_audit_review/);
  assert.match(missing.error.message, /audit-report/);
  // The submit digest passed as a review digest is well-formed, so the schema accepts it; the refusal still points the way.
  const wrong = await host.value('report', reportArgs(ack, ack.reportDigest));
  assert.equal(wrong.error.code, 'AUDIT_REVIEW_NOT_AUTHORIZED');
  assert.match(wrong.error.message, /A11Y_MCP_REVIEWER/);
  assert.match(wrong.error.message, /htmlReport/);
  for (const reply of [disabled, missing, wrong]) assert.ok(!JSON.stringify(reply).includes(manifest.projectRoot));

  // The suggested command renders the submitted proposal as it stands.
  const rendered = spawnSync(process.execPath, ['src/cli.js', ...ack.htmlReport.args], { encoding: 'utf8' });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(await fs.readFile(out, 'utf8'), /<!doctype html>/i);
});

test('stdio cancellation suppresses a successful submit reply and leaves the saved proposal unauthorized', { timeout: 20_000 }, async t => {
  const { manifest, open } = await project(t), host = await open({ pause: 'submit' });
  const run = await collect(host, manifest);
  const controller = new AbortController();
  const cancelled = assert.rejects(run.submit({ signal: controller.signal }), /Cancel synthetic request/);
  await host.mark('candidate-ready');
  const proposals = (await fs.readdir(run.directory)).filter(file => /^audit-proposal-.*\.json$/.test(file));
  assert.equal(proposals.length, 1);
  const proposal = JSON.parse(await fs.readFile(path.join(run.directory, proposals[0]), 'utf8'));
  const before = await treeBytes(run.directory);
  controller.abort('Cancel synthetic request');
  await cancelled;
  const args = reviewArgs(proposal, [decisionFor(run.findings[0])]);
  const queuedReview = host.call('review', args);
  // Listing follows the cancellation on stdin and can reply while the audit call is queued.
  await host.client.listTools();
  host.release();
  await host.mark('submit-succeeded');
  assert.equal((await queuedReview).structuredContent.error.code, 'AUDIT_SUBMISSION_NOT_AUTHORIZED');
  await refuse(host, 'report', reportArgs(proposal, unknownDigest), 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  assert.deepEqual(await treeBytes(run.directory), before);
  await host.close();
  host.assertSuppressed();
});

test('stdio EOF during submit leaves the saved proposal unauthorized on reconnection', { timeout: 20_000 }, async t => {
  const { manifest, open } = await project(t), host = await open({ pause: 'submit' });
  const run = await collect(host, manifest);
  const abandoned = assert.rejects(run.submit());
  await host.mark('candidate-ready');
  const proposals = (await fs.readdir(run.directory)).filter(file => /^audit-proposal-.*\.json$/.test(file));
  assert.equal(proposals.length, 1);
  const proposal = JSON.parse(await fs.readFile(path.join(run.directory, proposals[0]), 'utf8'));
  const before = await treeBytes(run.directory);
  await host.close();
  await abandoned;

  const reconnected = await open();
  await refuse(reconnected, 'review', reviewArgs(proposal, [decisionFor(run.findings[0])]), 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await refuse(reconnected, 'report', reportArgs(proposal, unknownDigest), 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  assert.deepEqual(await treeBytes(run.directory), before);
});

test('stdio cancellation disposes the unacknowledged replacement and preserves the previous run and report', { timeout: 20_000 }, async t => {
  const { manifest, open } = await project(t), host = await open({ pause: 'start', mode: { pin: '2026-07-28' } });
  const run = await collect(host, manifest);
  const ack = await run.submit();
  assert.equal(ack.success, true);
  const review = await host.value('review', reviewArgs(ack, [decisionFor(run.findings[0])]));
  const args = reportArgs(ack, review.reviewDigest);
  const html = reportHtml(await host.call('report', args), args);

  const controller = new AbortController();
  const replacement = host.value('start', { manifest: { ...manifest, url: 'http://localhost/deferred-start' } }, { signal: controller.signal });
  const cancelled = assert.rejects(replacement, /Cancel synthetic request/);
  await host.mark('candidate-ready');
  controller.abort('Cancel synthetic request');
  await cancelled;
  const queuedReport = host.call('report', args);
  await host.client.listTools();
  host.release();
  assert.equal(reportHtml(await queuedReport, args), html);
  await host.mark('candidate-closed');

  assert.equal((await host.value('close', { runId: run.runId })).success, true);
  const next = await host.value('start', { manifest });
  assert.equal(next.success, true);
  assert.notEqual(next.runId, run.runId);
  await refuse(host, 'report', args, 'AUDIT_SUBMISSION_NOT_AUTHORIZED', run.directory);
  await host.close();
  assert.equal(host.candidateCloses(), 1);
  host.assertSuppressed();
});

test('stdio transport settles a receipt on its own completed write and denies a failed write', { timeout: 5000 }, async t => {
  let writing = Promise.withResolvers();
  const output = new Writable({ write: (chunk, _encoding, complete) => writing.resolve({ frame: JSON.parse(chunk), complete }) });
  const transport = new AuditStdioTransport(new PassThrough(), output);
  await transport.start();
  t.after(() => transport.close());
  const controller = new AbortController();
  const result = { content: [{ type: 'text', text: '{"success":true}' }], structuredContent: { success: true }, isError: false };
  const expect = id => transport.expectReply({ id, signal: controller.signal }, result);
  const send = id => transport.send({ jsonrpc: '2.0', id, result });

  const delivered = expect(1);
  const unrelated = send(2);
  (await writing.promise).complete();
  await unrelated;
  writing = Promise.withResolvers();
  const matched = send(1);
  const { frame, complete } = await writing.promise;
  assert.equal(frame.id, 1);
  assert.equal(await Promise.race([delivered, 'pending']), 'pending');
  complete();
  await matched;
  assert.equal(await delivered, true);

  writing = Promise.withResolvers();
  const cancelled = new AbortController();
  const stale = transport.expectReply({ id: 3, signal: cancelled.signal }, result);
  const staleWrite = send(3);
  const oldWrite = await writing.promise;
  cancelled.abort();
  assert.equal(await stale, false);
  const current = expect(3);
  oldWrite.complete();
  await staleWrite;
  assert.equal(await Promise.race([current, 'pending']), 'pending');

  writing = Promise.withResolvers();
  const wrongReply = transport.send({ jsonrpc: '2.0', id: 3, result: { ...result, content: [] } });
  (await writing.promise).complete();
  await wrongReply;
  assert.equal(await current, false);

  writing = Promise.withResolvers();
  const failed = expect(5);
  const onDisconnect = expect(4);
  const failedWrite = assert.rejects(send(5), /Synthetic output failure/);
  (await writing.promise).complete(new Error('Synthetic output failure'));
  await failedWrite;
  assert.equal(await failed, false);
  assert.equal(await onDisconnect, false);
});

test('stdio report pages preserve the denominator and use only the authorized revision', { timeout: 20_000 }, async t => {
  const { manifest, open } = await project(t), host = await open(), run = await collect(host, manifest, 26);
  const ack = await run.submit();
  assert.equal(ack.success, true, JSON.stringify(ack));
  const review = await host.value('review', reviewArgs(ack, [decisionFor(run.findings.at(-1))]));
  assert.equal(review.success, true);
  assert.equal(review.pages, 2);
  const args = reportArgs(ack, review.reviewDigest);
  const before = await treeBytes(run.directory);
  const first = await host.call('report', args);
  const firstHtml = reportHtml(first, args);
  const second = await host.call('report', { ...args, page: 2 });
  const secondHtml = reportHtml(second, { ...args, page: 2 });
  assert.deepEqual(first.structuredContent.counts, review.counts);
  assert.deepEqual(second.structuredContent.counts, review.counts);
  assert.match(firstHtml, /Page 1 of 2/);
  assert.match(firstHtml, /Finding 25/);
  assert.doesNotMatch(firstHtml, /Finding 26/);
  assert.match(secondHtml, /Page 2 of 2/);
  assert.match(secondHtml, /Finding 26/);
  assert.doesNotMatch(secondHtml, /Finding 25/);
  assert.deepEqual(await treeBytes(run.directory), before);
});

test('production CLI stdio exposes both post-submit tools by default', { timeout: 20_000 }, async t => {
  const host = await connect(t, { enabled: false, production: true });
  const tools = (await host.client.listTools()).tools;
  assert.equal(tools.length, 5);
  const review = tools.find(tool => tool.name === 'a11y_audit_review');
  assert.deepEqual(review.inputSchema.required, ['runId', 'proposalDigest', 'independentOfAuditor', 'decisions']);
  assert.equal(review.inputSchema.additionalProperties, false);
  const report = tools.find(tool => tool.name === 'a11y_audit_report');
  assert.deepEqual(report.inputSchema.required, ['runId', 'proposalDigest', 'reviewDigest']);
  assert.equal(report.inputSchema.additionalProperties, false);
});

test('production CLI serves an acknowledged review over stdio on a local page', { timeout: 20_000 }, async t => {
  const host = await connect(t, { production: true, mode: 'auto' });
  const site = await localSite(t, '<!doctype html><title>Local audit fixture</title><button id="fixture"></button>');
  const start = await host.value('start', { manifest: { projectRoot: site.projectRoot, url: site.url, startupAxe: false } });
  assert.equal(start.success, true, JSON.stringify(start));
  const request = input => host.value('request', { runId: start.runId, request: input });
  const step = await request({ tool: 'step', actions: [{ action: 'inspect', selector: '#fixture' }, { action: 'screenshot' }] });
  assert.equal(step.success, true, JSON.stringify(step));
  const [inspect, screenshot] = step.records;
  const image = await host.call('request', { runId: start.runId, request: { tool: 'view', evidenceId: screenshot.evidenceId }, imageOutput: 'inline' });
  assert.equal(image.isError, false, JSON.stringify(image.structuredContent));
  assert.equal(image.content[1].mimeType, 'image/png');
  assert.deepEqual(Buffer.from(image.content[1].data, 'base64'), await fs.readFile(image.structuredContent.image.path));
  const raw = await fs.readFile(path.join(start.directory, `${inspect.evidenceId}.json`), 'utf8');
  assert.doesNotMatch(raw.trimEnd(), /\n/, 'MCP sessions write compact evidence JSON that submit, review and report then read');
  const record = JSON.parse(raw);
  const target = { evidenceId: inspect.evidenceId, nodeId: record.result.element.nodeId };
  const finding = { id: 'fixture-name', title: 'Private finding title', criterionId: '4.1.2', target,
    evidenceIds: [target.evidenceId, screenshot.evidenceId], method: 'dom', observation: 'The fixture button has no accessible name.',
    reason: 'The inspected button has no naming attributes.', applicability: 'Native button.', exceptions: 'None.', scope: 'Fixture button.' };
  const draft = await request({ tool: 'checkpoint', proposal: { auditor: { name: 'Fixture auditor' }, findings: [finding] } });
  assert.equal(draft.success, true, JSON.stringify(draft));
  const ack = await request({ tool: 'submit', checkpointDigest: draft.checkpoint.checkpointDigest });
  assert.equal(ack.success, true, JSON.stringify(ack));
  const review = await host.value('review', reviewArgs(ack, [decisionFor(finding)]));
  assert.equal(review.success, true, JSON.stringify(review));
  assert.equal(review.counts.confirmedFindings, 1);
  const args = reportArgs(ack, review.reviewDigest);
  assert.doesNotMatch(reportHtml(await host.call('report', args), args), /fixture-name|#fixture/);
  await host.close();
});
