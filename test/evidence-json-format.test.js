import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { digest } from '../src/evidence.js';
import { fixture } from './helpers.js';

const exec = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function cli(args, expected) {
  const result = await exec(process.execPath, ['src/cli.js', ...args]).catch(error => error);
  assert.equal(result.code ?? 0, expected, `${args.join(' ')}: ${result.stdout} ${result.stderr}`);
  return result.stdout;
}

async function collect(t) {
  const site = await fixture(t);
  const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'a11y-evidence-format-')));
  t.after(() => fs.rm(work, { recursive: true, force: true }));
  const manifestPath = path.join(work, 'manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify({ projectRoot: site.projectRoot, url: site.url,
    actions: [{ action: 'snapshot' }, { action: 'axe' }, { action: 'inspect', selector: '#save' }] }));
  const summary = JSON.parse(await cli(['audit', manifestPath, '--summary'], 0));
  return { site, work, reportPath: summary.reportPath };
}

// Rewrite a collection the way 0.3.0 saved it: two-space indented audit and ev files, with descriptors and the
// report digest recomputed for those bytes.
async function indentLike030(reportPath) {
  const audit = JSON.parse(await fs.readFile(reportPath, 'utf8'));
  for (const record of audit.records) {
    const { json: _json, ...body } = record;
    const bytes = Buffer.from(`${JSON.stringify(body, null, 2)}\n`);
    await fs.writeFile(record.json.path, bytes);
    record.json = { path: record.json.path, sha256: sha256(bytes), bytes: bytes.length };
  }
  const { reportDigest: _old, ...payload } = audit;
  audit.reportDigest = digest(payload);
  await fs.writeFile(reportPath, `${JSON.stringify(audit, null, 2)}\n`);
  return audit;
}

test('new audit and ev JSON is compact and each descriptor hashes the bytes written to disk', { timeout: 60_000 }, async t => {
  const { reportPath } = await collect(t);
  const raw = await fs.readFile(reportPath, 'utf8');
  assert.doesNotMatch(raw.trimEnd(), /\n/, 'the audit document is one line');
  const audit = JSON.parse(raw);
  assert.ok(audit.records.length >= 3);
  for (const record of audit.records) {
    const bytes = await fs.readFile(record.json.path);
    assert.doesNotMatch(bytes.toString('utf8').trimEnd(), /\n/, `${record.evidenceId}.json is one line`);
    assert.equal(bytes.length, record.json.bytes);
    assert.equal(sha256(bytes), record.json.sha256);
  }
  assert.equal(JSON.parse(await cli(['audit-check', reportPath, '--summary'], 0)).status, 'current');
});

test('0.3.0 indented audit and ev evidence still reads and verifies through check, submit, review, report and inventory', { timeout: 60_000 }, async t => {
  const { work, reportPath } = await collect(t);
  const audit = await indentLike030(reportPath);
  assert.match(await fs.readFile(reportPath, 'utf8'), /\n  "records"/);
  assert.equal(JSON.parse(await cli(['audit-check', reportPath, '--summary'], 0)).status, 'current');

  const inspect = audit.records.find(record => record.action === 'inspect');
  const target = { evidenceId: inspect.evidenceId, nodeId: inspect.result.element.nodeId };
  const finding = { id: 'legacy-layout', title: 'Fixture finding', criterionId: '4.1.2', target, evidenceIds: [target.evidenceId], method: 'dom',
    observation: 'Fixture observation.', reason: 'Fixture reason.', applicability: 'Native button.', exceptions: 'None.', scope: 'Fixture button.' };
  const findingsPath = path.join(work, 'findings.json');
  await fs.writeFile(findingsPath, JSON.stringify({ auditor: { name: 'Fixture auditor' }, findings: [finding] }));
  const proposal = JSON.parse(await cli(['audit-submit', reportPath, findingsPath, '--summary'], 1));
  const reviewPath = path.join(work, 'review.json');
  await fs.writeFile(reviewPath, JSON.stringify({ reviewer: { name: 'Fixture reviewer', independentOfAuditor: true }, decisions: [{
    findingId: finding.id, verdict: 'supported', reason: 'Synthetic review schema exercise of the legacy layout.',
    checks: { evidenceSupport: 'supported', criterionMapping: 'supported', scope: 'supported', prerequisites: 'supported' },
    directEvidence: { evidenceId: target.evidenceId, nodeIds: [target.nodeId],
      criterionClause: '4.1.2 requires a programmatically determinable component name.',
      explanation: 'Retained fixture button inspect record used to exercise the review path.' } }] }));
  // The fixture button is named, so the decision stays in needs_review and the CLI saves a partial review (exit 2).
  const reviewed = JSON.parse(await cli(['audit-review', proposal.reportPath, reviewPath, '--summary'], 2));
  assert.ok(reviewed.reportPath);
  assert.equal(JSON.parse(await cli(['audit-check', reviewed.reportPath, '--summary'], 0)).status, 'current');

  const htmlPath = path.join(work, 'report.html');
  await cli(['audit-report', reviewed.reportPath, '--out', htmlPath], 0);
  assert.match(await fs.readFile(htmlPath, 'utf8'), /legacy-layout/);
  const inventory = JSON.parse(await cli(['audit-inventory', reportPath, '--limit', '1'], 0));
  assert.equal(inventory.success, true);

  // The indented files keep their integrity checks: one changed byte is still detected.
  const evidence = audit.records[0].json.path, original = await fs.readFile(evidence, 'utf8');
  await fs.writeFile(evidence, original.replace('\n  ', '\n   '));
  const tampered = JSON.parse(await cli(['audit-check', reportPath, '--summary'], 1));
  assert.equal(tampered.status, 'error'); assert.equal(tampered.errors[0].code, 'AUDIT_ARTIFACT_INTEGRITY_MISMATCH');
});
