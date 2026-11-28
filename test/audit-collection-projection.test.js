import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkAudit } from 'a11y-agent-kit';
import { fixture } from './helpers.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const html = `<!doctype html><html lang="en"><title>Fixture</title><main><h1>Fixture</h1>
  <button id="bad" onclick="this.setAttribute('aria-label', 'Fixture action')"></button>
  <div id="contrast" style="background-image:linear-gradient(#fff,#000);color:#777">Contrast sample</div>
</main></html>`;

function assertProjection(report, notes) {
  assert.equal(report.status, 'collected');
  assert.equal(report.summary.wholeCriteriaAssessed, 0);
  assert.equal(report.summary.conformanceStatus, 'not_assessed');
  assert.deepEqual(report.manifest.standard, { version: '2.2', targetLevel: 'AA' });
  assert.equal(report.standard.criteria.length, 55);
  assert.deepEqual(report.records.map(record => [record.evidenceId, record.action, record.success]), [
    ['ev-0001', 'snapshot', true], ['ev-0002', 'axe', true], ['ev-0003', 'click', true], ['ev-0004', 'axe', true],
  ]);

  const nameRule = { disposition: 'violations', ruleId: 'button-name', criterionId: '4.1.2', selector: '#bad' };
  const contrastRule = { disposition: 'incomplete', ruleId: 'color-contrast', criterionId: '1.4.3', selector: '#contrast' };
  const scans = [
    [report.records[1], [nameRule, contrastRule]],
    [report.records[3], [contrastRule]],
  ];
  assert.deepEqual(report.records[3].result.axe.violations, []);
  const candidates = [];
  for (const [record, rulesForScan] of scans) {
    for (const { disposition, ruleId, criterionId, selector } of rulesForScan) {
      const rules = record.result.axe[disposition];
      assert.deepEqual(rules.map(rule => rule.id), [ruleId]);
      assert.deepEqual(rules[0].nodes.map(node => node.target), [[selector]]);
      candidates.push({
        candidateId: `candidate-${String(candidates.length + 1).padStart(4, '0')}`,
        source: 'axe', disposition, ruleId, criterionIds: [criterionId], evidenceIds: [record.evidenceId],
        stateId: record.after.stateId, documentId: record.after.documentId,
        targets: rules[0].nodes.map(node => ({ selector: node.target, failureSummary: node.failureSummary || null })),
        status: 'needs_review',
        note: 'An automated observation is a candidate for independent review, not an established WCAG violation.',
      });
    }
  }
  assert.deepEqual(report.candidates, candidates);
  assert.equal(report.summary.candidates, 3);

  const expectedEvidence = new Map([['4.1.2', ['ev-0002']], ['1.4.3', ['ev-0002', 'ev-0004']]]);
  assert.deepEqual(report.coverage, report.standard.criteria.map(({ id, level, url }) => {
    const evidenceIds = expectedEvidence.get(id) ?? [];
    const status = evidenceIds.length ? 'needs_review' : 'not_tested';
    return { id, level, url, status, evidenceIds, scope: 'partial', note: notes[status] };
  }));
}

test('batch and live CLI reports retain ordered axe and coverage rows and verify through the SDK', { timeout: 150_000 }, async t => {
  const { projectRoot, url } = await fixture(t, html);
  const manifest = { projectRoot, url, wallSeconds: 120 };
  const actions = [{ action: 'snapshot' }, { action: 'axe' }, { action: 'click', selector: '#bad' }, { action: 'axe' }];
  const inputs = path.join(projectRoot, 'evidence');
  await fs.mkdir(inputs);

  async function run(command, manifest, input = '') {
    const file = path.join(inputs, `${command}.json`);
    await fs.writeFile(file, JSON.stringify(manifest));
    const result = execute(process.execPath, [cli, command, file], { maxBuffer: 16 * 1024 * 1024, signal: t.signal });
    result.child.stdin.end(input);
    const { stdout } = await result;
    return stdout.trim().split('\n').map(line => JSON.parse(line));
  }

  const batch = await run('audit', { ...manifest, actions });
  assert.equal(batch.length, 1);
  const requests = [...actions, { command: 'finish' }].map(action => JSON.stringify(action));
  const live = await run('audit-live', manifest, `${requests.join('\n')}\n`);
  assert.deepEqual(live.map(line => line.type), ['session', 'record', 'record', 'record', 'record', 'finished']);

  const liveNote = 'The whole criterion remains unassessed. Collected observations and automated candidates require independent review.';
  for (const [report, notes] of [
    [batch[0], {
      needs_review: 'Partial automated candidates require evidence and criterion review; the whole criterion is unassessed.',
      not_tested: 'No whole-criterion assessment was performed. Observations elsewhere do not establish a pass.',
    }],
    [live.at(-1).report, { needs_review: liveNote, not_tested: liveNote }],
  ]) {
    const saved = JSON.parse(await fs.readFile(report.reportPath, 'utf8'));
    assert.deepEqual(saved, report);
    assertProjection(saved, notes);
    assert.equal((await checkAudit(report.reportPath)).status, 'current');
  }
});
