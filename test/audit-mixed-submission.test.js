import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { openAuditAgent } from '../src/audit/agent.js';
import { checkAudit } from '../src/audit/review.js';
import { fixture } from './helpers.js';

// First-party synthetic page: three unnamed buttons and three images without alt text, so axe yields more than one 5-row page,
// plus text over a gradient that axe can only report as incomplete (inventoried, never a candidate).
const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const html = `<!doctype html><html lang="en"><head><title>Mixed submission</title></head><body><main><h1>Mixed submission</h1>
${[1, 2, 3].map(i => `<button id="icon-${i}" type="button"></button>`).join('')}
${[1, 2, 3].map(i => `<img id="photo-${i}" src="${pixel}" width="40" height="40">`).join('')}
<p id="faded" style="background-image:linear-gradient(#fff,#000);color:#888">Text over a gradient</p>
</main></body></html>`;
const auditor = { name: 'Mixed submission maker' };
const original = (agent, id) => fs.readFile(path.join(agent.directory, `${id}.json`), 'utf8').then(JSON.parse);

test('a direct submit mixes an authored DOM finding with an adopted axe finding and queues both for review', async t => {
  let agent;
  t.after(() => agent?.close()); // registered before the fixture so it runs before the project directory is removed
  const site = await fixture(t, html);
  agent = await openAuditAgent({ projectRoot: site.projectRoot, url: site.url });

  const step = await agent.request({ tool: 'step', actions: [{ action: 'snapshot' }, { action: 'axe' }, { action: 'inspect', selector: '#photo-1' }] });
  assert.equal(step.success, true, JSON.stringify(step));
  const [snapshotId, axeId, inspectId] = step.records.map(row => row.evidenceId);
  const axeRecord = await original(agent, axeId), inspected = await original(agent, inspectId);
  assert.equal(axeRecord.action, 'axe'); assert.equal(inspected.action, 'inspect');

  // (1) Enumerate the axe candidates five at a time until the cursor runs out.
  const pages = [];
  for (let request = { tool: 'read', evidenceId: axeId, options: { view: 'axe', limit: 5 } }; request;) {
    const page = await agent.request(request);
    assert.equal(page.success, true, JSON.stringify(page));
    assert.ok(page.candidates.length > 0 && page.candidates.length <= 5);
    pages.push(page); request = page.pagination.nextRequest;
  }
  const candidates = pages.flatMap(page => page.candidates), total = pages[0].counts.candidates;
  const violationNodes = axeRecord.result.axe.violations.reduce((sum, rule) => sum + rule.nodes.length, 0);
  assert.ok(pages.length >= 2, 'six faulty elements need more than one 5-row page');
  assert.equal(pages.length, Math.ceil(total / 5));
  for (const page of pages.slice(0, -1)) { assert.equal(page.candidates.length, 5); assert.equal(page.pagination.complete, false); }
  assert.equal(total, violationNodes);
  assert.equal(pages.at(-1).pagination.complete, true);
  assert.equal(candidates.length, total);
  assert.equal(new Set(candidates.map(row => row.candidateId)).size, total);
  const button = candidates.find(row => row.ruleId === 'button-name' && row.target[0] === '#icon-1');
  assert.equal(button?.adoptable, true); assert.deepEqual(button.criterionIds, ['4.1.2']);
  assert.ok(candidates.some(row => row.ruleId === 'image-alt' && row.adoptable));

  // (2) A non-axe record has no axe candidates: it cannot be paged as one and none of its IDs can be adopted.
  for (const evidenceId of [snapshotId, inspectId]) {
    const read = await agent.request({ tool: 'read', evidenceId, options: { view: 'axe', limit: 5 } });
    assert.equal(read.success, false); assert.equal(read.error.code, 'NOT_AN_AXE_RECORD', JSON.stringify(read.error));
    const adopt = await agent.request({ tool: 'checkpoint', proposal: { auditor, adoptAxe: [`${evidenceId}:image-alt:0`] } });
    assert.equal(adopt.success, false); assert.equal(adopt.error.code, 'INVALID_AXE_ADOPTION', JSON.stringify(adopt.error));
    assert.match(adopt.error.message, /Unknown axe violation candidate ID/);
    assert.deepEqual(adopt.delivery, { checkpoint: 'none', submission: 'unsubmitted' }, 'a refused checkpoint saves nothing');
  }

  // (3) Submit directly, without a checkpoint: one hand-authored finding plus one adopted axe candidate.
  const node = inspected.result.element;
  const authored = { id: 'authored-photo-1', title: 'Image has no text alternative', criterionId: '1.1.1',
    target: { evidenceId: inspectId, nodeId: node.nodeId }, evidenceIds: [inspectId],
    observation: 'The inspected image has no alt attribute and no other name source.', reason: 'A non-text image needs a text alternative.',
    applicability: 'Rendered image in this state.', exceptions: 'Not marked decorative.', scope: 'Only this original target.', method: 'dom' };
  const submitted = await agent.request({ tool: 'submit', proposal: { auditor, findings: [authored], adoptAxe: [button.candidateId] } });
  assert.equal(submitted.success, true, JSON.stringify(submitted));
  assert.equal(submitted.status, 'needs_review'); assert.equal(submitted.checkpointDigest, null);
  assert.deepEqual(submitted.delivery, { checkpoint: 'none', submission: 'submitted' });
  assert.equal(submitted.wholeCriteriaAssessed, 0); assert.equal(submitted.conformanceStatus, 'not_assessed');
  assert.deepEqual(submitted.adoption && { requested: submitted.adoption.requested, candidatesAdopted: submitted.adoption.candidatesAdopted,
    findingsAdded: submitted.adoption.findingsAdded }, { requested: 1, candidatesAdopted: 1, findingsAdded: 1 });
  assert.deepEqual(submitted.counts, { originalFindings: 2, confirmedFindings: 0, verificationQueue: 2, rejectedObservations: 0,
    collectedCandidates: axeRecord.result.axe.violations.length + axeRecord.result.axe.incomplete.length });
  // The inventory denominator is every retained axe node (violations and incomplete), all still unresolved.
  const observed = ['violations', 'incomplete'].reduce((sum, bucket) => sum + axeRecord.result.axe[bucket].reduce((n, rule) => n + rule.nodes.length, 0), 0);
  assert.ok(axeRecord.result.axe.incomplete.length > 0, 'fixture must produce an incomplete result'); assert.ok(observed > total);
  assert.deepEqual(submitted.inventory.counts, { observations: observed, unresolved: observed, linked: 0, ignored: 0 });

  const stored = JSON.parse(await fs.readFile(submitted.proposalReportPath, 'utf8'));
  assert.equal((await checkAudit(stored.reportPath)).status, 'current');
  assert.equal(stored.status, 'needs_review'); assert.equal(stored.semanticValidation, 'not_reviewed');
  assert.equal(Object.hasOwn(stored, 'adoptAxe'), false); assert.equal(Object.hasOwn(stored, 'sourceCheckpoint'), false);
  assert.deepEqual(stored.confirmedFindings, []); assert.deepEqual(stored.rejectedObservations, []);
  assert.equal(stored.findings.length, 2);
  const mine = stored.findings.find(row => row.id === authored.id), axe = stored.findings.find(row => row.axeCandidateId === button.candidateId);
  assert.ok(mine && axe); assert.notEqual(mine.id, axe.id);
  assert.equal(axe.id, `axe:${button.candidateId}:4.1.2`);
  // Provenance stays separate: only the adopted row claims axe as its source and carries a candidate ID.
  assert.equal(Object.hasOwn(mine, 'source'), false); assert.equal(Object.hasOwn(mine, 'axeCandidateId'), false);
  assert.equal(axe.source, 'axe'); assert.equal(axe.method, 'dom'); assert.equal(axe.criterionId, '4.1.2');
  assert.deepEqual(mine.target, authored.target); assert.deepEqual(mine.evidenceIds, [inspectId]);
  assert.deepEqual(axe.target, { evidenceId: axeId, nodeId: button.nodeId }); assert.deepEqual(axe.evidenceIds, [axeId]);
  // Both sit in the verification queue; neither is accepted automatically.
  assert.deepEqual(stored.verificationQueue.map(row => row.id).sort(), [authored.id, axe.id].sort());
  for (const row of stored.verificationQueue) assert.ok(row.missingEvidence.includes('Independent per-finding semantic review is required.'), row.id);
  const byCriterion = new Map(stored.coverage.map(row => [row.id, row]));
  for (const [criterionId, findingId] of [['1.1.1', authored.id], ['4.1.2', axe.id]]) {
    const row = byCriterion.get(criterionId);
    assert.deepEqual([row.status, row.wholeCriterion, row.findingIds, row.confirmedFindingIds], ['needs_review', 'not_assessed', [findingId], []], criterionId);
  }
});
