import test from 'node:test';
import assert from 'node:assert/strict';
import { openAuditAgent } from '../src/audit/agent.js';
import { openAuditSession } from '../src/audit/live.js';
import { ToolError } from '../src/evidence.js';
import { fixture } from './helpers.js';

// Default-agent step accounting: requested cost, returned rows, action outcomes and performed records are
// counted separately. Every case runs the real live session on the synthetic helpers fixture; a case that
// needs an unperformed row, a short observer chain or a dispatch exception wraps that session and
// replaces only the dispatch it names. Calls to the wrapper are counted, so a refused batch can show it
// reached no dispatch at all.
async function startAgent(t, manifest = {}, hooks = () => ({})) {
  // After-hooks run in registration order: seal the session before the fixture removes its directory.
  let agent, real;
  t.after(() => agent?.close());
  const site = await fixture(t);
  const calls = { perform: 0, observeStatus: 0 };
  agent = await openAuditAgent({ projectRoot: site.projectRoot, url: site.url, ...manifest }, { openAuditSession: async retained => {
    real = await openAuditSession(retained);
    const replace = hooks(real);
    return Object.freeze({ runId: real.runId, directory: real.directory, manifest: real.manifest, startedAt: real.startedAt, deadlineAt: real.deadlineAt,
      perform: action => { calls.perform++; return replace.perform ? replace.perform(action, calls.perform) : real.perform(action); },
      observeStatus: action => { calls.observeStatus++; return replace.observeStatus ? replace.observeStatus(action, calls.observeStatus) : real.observeStatus(action); },
      probeSelectors: real.probeSelectors, finish: real.finish, finished: real.finished,
      get status() { return real.status; }, get records() { return real.records; }, get dnsCheck() { return real.dnsCheck; } });
  } });
  return { agent, calls, executed: () => real.records.length };
}

const actionCounters = ({ requestedActions, remainingActions, returnedActions, successfulActions, failedActions }) =>
  ({ requestedActions, remainingActions, returnedActions, successfulActions, failedActions });
const observe = { action: 'observe_status', trigger: { action: 'click', selector: '#save' }, windowMs: 200 };

test('a performed row whose action failed completes the step and counts as performed', async t => {
  const { agent, calls, executed } = await startAgent(t);
  const step = await agent.request({ tool: 'step', actions: [
    { action: 'inspect_many', selectors: ['#save', '#email', '#status'] }, { action: 'click', selector: '#missing' },
  ] });
  assert.equal(step.success, true, JSON.stringify(step).slice(0, 600));
  assert.deepEqual(step.records.map(row => [row.evidenceId, row.action, row.success, row.errorCode]),
    [['ev-0001', 'inspect_many', true, undefined], ['ev-0002', 'click', false, 'RUNTIME_ERROR']]);
  // The failed click observed the page before and after; it is a performed record, not a missing one.
  assert.equal(typeof step.records[1].stateId, 'string');
  assert.deepEqual(step.errors, []);
  assert.equal(step.notPerformed, 0);
  // One inspect_many costs one action and returns one record, whatever the number of selectors.
  assert.deepEqual(actionCounters(step.budget), { requestedActions: 2, remainingActions: 178, returnedActions: 2, successfulActions: 1, failedActions: 1 });
  assert.deepEqual(calls, { perform: 2, observeStatus: 0 });
  assert.equal(executed(), 2);
});

test('an unperformed row marker leaves the step incomplete and reports it as not performed', async t => {
  // The marker shapes the live session retains for an action it did not run (src/audit/live.js), each field alone.
  const markers = [{ executed: false, status: 'not_run' }, { status: 'not_run' }, { executed: false }];
  for (const [index, marker] of markers.entries()) {
    await t.test(JSON.stringify(marker), async t => {
      const { agent, calls, executed } = await startAgent(t, {}, real => ({ perform: (action, call) => call === 2
        ? Promise.resolve({ evidenceId: `ev-marker-${index}`, action: action.action, success: false, before: null, after: null,
          result: { ...marker, reason: 'AUDIT_ACTION_BUDGET_EXCEEDED' },
          error: { code: 'AUDIT_ACTION_BUDGET_EXCEEDED', message: 'This requested action was not run.', stage: action.action } })
        : real.perform(action) }));
      const step = await agent.request({ tool: 'step', actions: [{ action: 'snapshot' }, { action: 'click', selector: '#save' }] });
      assert.equal(step.success, false, JSON.stringify(step).slice(0, 600));
      assert.deepEqual(step.records.map(row => [row.action, row.success, typeof row.stateId, row.errorCode]),
        [['snapshot', true, 'string', undefined], ['click', false, 'object', 'AUDIT_ACTION_BUDGET_EXCEEDED']]);
      assert.equal(step.records[1].stateId, null);
      assert.deepEqual(step.errors, []);
      assert.equal(step.notPerformed, 1);
      assert.deepEqual(actionCounters(step.budget), { requestedActions: 2, remainingActions: 178, returnedActions: 2, successfulActions: 1, failedActions: 1 });
      assert.deepEqual(calls, { perform: 2, observeStatus: 0 });
      assert.equal(executed(), 1, 'the marked click never reached the browser');
    });
  }
});

test('an observer chain of other than three records leaves the step incomplete', async t => {
  await t.test('short chain', async t => {
    const { agent, calls, executed } = await startAgent(t, {}, real => ({ observeStatus: async action => (await real.observeStatus(action)).slice(0, 2) }));
    const step = await agent.request({ tool: 'step', actions: [observe] });
    assert.equal(step.success, false, JSON.stringify(step).slice(0, 600));
    assert.deepEqual(step.records.map(row => [row.evidenceId, row.action, row.success]), [['ev-0001', 'snapshot', true], ['ev-0002', 'click', true]]);
    assert.deepEqual(step.errors, []);
    assert.equal(step.notPerformed, 1);
    assert.deepEqual(actionCounters(step.budget), { requestedActions: 3, remainingActions: 177, returnedActions: 2, successfulActions: 2, failedActions: 0 });
    assert.deepEqual(calls, { perform: 0, observeStatus: 1 });
    assert.equal(executed(), 3);
  });
  await t.test('long chain', async t => {
    const { agent, calls, executed } = await startAgent(t, {}, real => ({ observeStatus: async action => {
      const chain = await real.observeStatus(action);
      return [...chain, chain[2]];
    } }));
    const step = await agent.request({ tool: 'step', actions: [observe] });
    // Four performed rows against three expected: still not a complete record, and never a negative shortfall.
    assert.equal(step.success, false, JSON.stringify(step).slice(0, 600));
    assert.equal(step.records.length, 4);
    assert.deepEqual(step.errors, []);
    assert.equal(step.notPerformed, 0);
    assert.deepEqual(actionCounters(step.budget), { requestedActions: 3, remainingActions: 177, returnedActions: 4, successfulActions: 4, failedActions: 0 });
    assert.deepEqual(calls, { perform: 0, observeStatus: 1 });
    assert.equal(executed(), 3);
  });
});

test('a dispatch exception after a successful prefix reports its record index and keeps the prefix', async t => {
  const { agent, calls, executed } = await startAgent(t, {}, real => ({ perform: (action, call) => call === 2
    ? Promise.reject(new ToolError('AUDIT_TEST_DISPATCH', 'Synthetic dispatch rejection.'))
    : real.perform(action) }));
  const step = await agent.request({ tool: 'step', actions: [observe, { action: 'snapshot' }, { action: 'snapshot' }, { action: 'snapshot' }] });
  assert.equal(step.success, false, JSON.stringify(step).slice(0, 600));
  // The index counts returned records (three from the observer, one snapshot), not actions.
  assert.deepEqual(step.errors, [{ index: 4, code: 'AUDIT_TEST_DISPATCH' }]);
  assert.deepEqual(step.records.map(row => [row.evidenceId, row.action, row.success]),
    [['ev-0001', 'snapshot', true], ['ev-0002', 'click', true], ['ev-0003', 'snapshot', true], ['ev-0004', 'snapshot', true]]);
  assert.equal(step.notPerformed, 2);
  assert.deepEqual(actionCounters(step.budget), { requestedActions: 6, remainingActions: 174, returnedActions: 4, successfulActions: 4, failedActions: 0 });
  // The loop stops at the exception; the final snapshot is never dispatched.
  assert.deepEqual(calls, { perform: 2, observeStatus: 1 });
  assert.equal(executed(), 4);
});

test('a batch over the remaining allowance is refused before any dispatch and changes no action counter', async t => {
  const { agent, calls, executed } = await startAgent(t, { maxActions: 5 });
  const first = await agent.request({ tool: 'step', actions: [{ action: 'snapshot' }] });
  assert.equal(first.success, true, JSON.stringify(first).slice(0, 600));
  const before = actionCounters(first.budget);
  assert.deepEqual(before, { requestedActions: 1, remainingActions: 4, returnedActions: 1, successfulActions: 1, failedActions: 0 });
  // observe_status costs three, so this batch asks for five against four remaining.
  for (const actions of [[observe, { action: 'snapshot' }, { action: 'snapshot' }], [{ action: 'inspect_many', selectors: ['#save'] }, observe, { action: 'snapshot' }]]) {
    const refused = await agent.request({ tool: 'step', actions });
    assert.equal(refused.success, false);
    assert.equal(refused.error.code, 'ACTION_BUDGET_EXHAUSTED');
    assert.equal(Object.hasOwn(refused, 'records'), false);
    assert.equal(Object.hasOwn(refused, 'notPerformed'), false);
    assert.deepEqual(actionCounters(refused.budget), before);
  }
  assert.deepEqual(calls, { perform: 1, observeStatus: 0 });
  assert.equal(executed(), 1);
  // A batch that exactly uses the remaining allowance is admitted.
  const exact = await agent.request({ tool: 'step', actions: [observe, { action: 'snapshot' }] });
  assert.equal(exact.success, true, JSON.stringify(exact).slice(0, 600));
  assert.deepEqual(actionCounters(exact.budget), { requestedActions: 5, remainingActions: 0, returnedActions: 5, successfulActions: 5, failedActions: 0 });
  assert.equal(exact.budget.toolCalls, 4, 'refused batches still count as tool calls');
});

test('an admitted batch whose later dispatch fails keeps its full reservation and never goes below zero', async t => {
  const { agent, calls, executed } = await startAgent(t, { maxActions: 5 }, () => ({
    observeStatus: () => Promise.reject(new ToolError('AUDIT_TEST_DISPATCH', 'Synthetic observer rejection.')) }));
  const step = await agent.request({ tool: 'step', actions: [{ action: 'snapshot' }, observe, { action: 'snapshot' }] });
  assert.equal(step.success, false, JSON.stringify(step).slice(0, 600));
  assert.deepEqual(step.errors, [{ index: 1, code: 'AUDIT_TEST_DISPATCH' }]);
  assert.deepEqual(step.records.map(row => [row.evidenceId, row.action, row.success]), [['ev-0001', 'snapshot', true]]);
  assert.equal(step.notPerformed, 4);
  // Charged at admission: all five units, although one record returned.
  assert.deepEqual(actionCounters(step.budget), { requestedActions: 5, remainingActions: 0, returnedActions: 1, successfulActions: 1, failedActions: 0 });
  assert.deepEqual(calls, { perform: 1, observeStatus: 1 });
  const refused = await agent.request({ tool: 'step', actions: [{ action: 'snapshot' }] });
  assert.equal(refused.success, false);
  assert.equal(refused.error.code, 'ACTION_BUDGET_EXHAUSTED');
  assert.deepEqual(actionCounters(refused.budget), actionCounters(step.budget));
  assert.deepEqual(calls, { perform: 1, observeStatus: 1 });
  assert.equal(executed(), 1);
});
