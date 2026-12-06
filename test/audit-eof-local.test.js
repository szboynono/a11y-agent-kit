import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { openAuditAgent } from '../src/audit/agent.js';
import { registerAuditTools } from '../src/audit/mcp.js';
import { checkAudit } from '../src/audit/review.js';
import { readAuditDocument } from '../src/audit/store.js';
import { digest } from '../src/evidence.js';
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return {promise,resolve}; };
async function setup(t, opening = false, action = {action:'wait',ms:1}, observation = {success:true,before:null,after:null,result:{}}) {
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'eof-contract-')));
 await fs.writeFile(path.join(root,'index.html'),'<p>local</p>');
 const entered=deferred(), release=deferred(), launched=deferred(), launchRelease=deferred();
 let closed=0, dispatched=0;
 const browser={axeTags:[],start:async()=>{launched.resolve();if(opening)await launchRelease.promise;return {};},close:async()=>{closed++; release.resolve();launchRelease.resolve();return [];},execute:async()=>{dispatched++;entered.resolve();await release.promise;return observation;}};
 const handlers=new Map(),server={registerTool:(n,s,h)=>handlers.set(n,h),close:async()=>{},server:{}};
 registerAuditTools(server,{openAgent:(input,opts)=>openAuditAgent(input,{...opts,liveOptions:{createBrowser:()=>browser}})});
 t.after(async () => {
   try { await server.closeAudit({ reason: 'eof' }); }
   finally { await fs.rm(root, { recursive: true, force: true }); }
 });
 const start=()=>handlers.get('a11y_audit_start')({manifest:{projectRoot:root,url:'http://localhost/',startupAxe:false}});
 const request=(runId,request={tool:'step',actions:[action]})=>handlers.get('a11y_audit_request')({runId,request});
 return {server,start,request,entered,release,launched,closed:()=>closed,dispatched:()=>dispatched};
}

test('default MCP retries a failed proposal write with a corrected checkpoint in the same sealed run', async t => {
  const documentId = 'doc-fixture';
  const state = { documentId, stateId: digest(documentId), url: 'http://localhost/' };
  const node = { documentId, nodeId: `${documentId}:n000001`, selector: '#target', tag: 'button', text: '' };
  const f = await setup(t, false, { action: 'snapshot' }, { success: true, before: state, after: state, result: { nodes: [node] } });
  f.release.resolve();
  const started = (await f.start()).structuredContent;
  assert.equal(started.success, true, JSON.stringify(started));
  const { runId, directory } = started;
  const request = async input => (await f.request(runId, input)).structuredContent;
  const proposals = async () => (await fs.readdir(directory)).filter(name => name.startsWith('audit-proposal-'));
  const step = await request();
  assert.equal(step.success, true, JSON.stringify(step));
  const [{ evidenceId }] = step.records;
  const original = path.join(directory, `${evidenceId}.json`);
  const originalBytes = await fs.readFile(original);
  const finding = {
    id: 'F1', title: 'Unnamed control', criterionId: '4.1.2',
    target: { evidenceId, nodeId: node.nodeId }, evidenceIds: [evidenceId],
    observation: 'The captured button has no visible text.', reason: 'Review the programmatic name of this control.',
    applicability: 'The target is a native button.', exceptions: 'No exception identified.', scope: 'The captured page state.',
  };
  const auditor = { name: 'Checkpoint fixture auditor' };
  const draft = await request({ tool: 'checkpoint', proposal: { auditor, findings: [finding] } });
  assert.equal(draft.success, true, JSON.stringify(draft));
  assert.equal(draft.sealed, false);
  assert.deepEqual(draft.delivery, { checkpoint: 'saved', submission: 'unsubmitted' });
  assert.deepEqual(await proposals(), []);

  // Fail the proposal file open while allowing the collection and evidence reads to use real storage.
  const open = fs.open;
  const fault = t.mock.method(fs, 'open', (pathname, ...args) => {
    if (path.dirname(pathname) === directory && path.basename(pathname).startsWith('audit-proposal-')) {
      throw Object.assign(new Error('Synthetic proposal write failure'), { code: 'EIO' });
    }
    return open(pathname, ...args);
  });
  syncBuiltinESMExports();
  let failed;
  try {
    failed = await request({ tool: 'submit', checkpointDigest: draft.checkpoint.checkpointDigest });
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(failed.success, false);
  assert.equal(failed.error.code, 'EIO');
  assert.equal(failed.sealed, true);
  assert.deepEqual(failed.delivery, { checkpoint: 'saved', submission: 'unsubmitted' });
  assert.match(failed.next, /retained evidence/);
  assert.deepEqual(await proposals(), []);

  const refused = await request({ tool: 'step', actions: [{ action: 'snapshot' }] });
  assert.equal(refused.error.code, 'AUDIT_AGENT_CLOSED');
  assert.equal(refused.budget.requestedActions, step.budget.requestedActions);
  assert.equal(f.dispatched(), 1);
  const retained = await request({ tool: 'read', evidenceId, options: { view: 'nodes' } });
  assert.equal(retained.success, true, JSON.stringify(retained));
  assert.deepEqual(retained.nodes.map(row => row.nodeId), [node.nodeId]);

  const corrected = { auditor, findings: [{ ...finding, title: 'Button name needs review', scope: 'Only the captured target.' }] };
  const saved = await request({ tool: 'checkpoint', proposal: corrected });
  assert.equal(saved.success, true, JSON.stringify(saved));
  assert.equal(saved.runId, runId);
  assert.equal(saved.sealed, true);
  assert.equal(saved.checkpoint.version, draft.checkpoint.version + 1);
  assert.notEqual(saved.checkpoint.checkpointDigest, draft.checkpoint.checkpointDigest);
  assert.deepEqual(saved.delivery, { checkpoint: 'saved', submission: 'unsubmitted' });
  assert.deepEqual(await proposals(), []);

  const { checkpointPath, checkpointDigest } = saved.checkpoint;
  const submitted = await request({ tool: 'submit', checkpointDigest });
  assert.equal(submitted.success, true, JSON.stringify(submitted));
  assert.equal(submitted.runId, runId);
  assert.equal(submitted.status, 'needs_review');
  assert.deepEqual(submitted.delivery, { checkpoint: 'saved', submission: 'submitted' });
  assert.deepEqual(await proposals(), [path.basename(submitted.proposalReportPath)]);
  const stored = await readAuditDocument(submitted.proposalReportPath);
  assert.equal(stored.status, 'needs_review');
  assert.deepEqual(stored.sourceCheckpoint, { checkpointPath, checkpointDigest });
  assert.deepEqual(stored.findings, corrected.findings);
  assert.deepEqual(stored.confirmedFindings, []);
  assert.deepEqual(submitted.sourceAudit, saved.sourceAudit);
  const collection = await readAuditDocument(submitted.sourceAudit.reportPath);
  assert.deepEqual(collection.records.map(row => row.evidenceId), [evidenceId]);
  assert.deepEqual(await fs.readFile(original), originalBytes);
  assert.equal((await checkAudit(stored.reportPath)).status, 'current');
  assert.equal((await f.server.closeAudit({ reason: 'eof' })).status, 'submitted');
});

for (const options of [{ reason: 'eof' }, { reason: 'interrupted', signal: 'SIGTERM' }]) {
  test(`MCP ${options.signal ?? 'EOF'} cancels a replacement and closes a late arrival`, { timeout: 5000 }, async () => {
    const handlers = new Map();
    const server = { registerTool: (name, _schema, handler) => handlers.set(name, handler), close: async () => {}, server: {} };
    const entered = deferred(), release = deferred(), closeEntered = deferred(), finishClose = deferred();
    let attempts = 0, firstCloses = 0, dispatched = 0;
    const first = { runId: 'first', status: 'open', budget: () => ({}), close: async () => {
      firstCloses++;
      return { success: true };
    } };
    registerAuditTools(server, { openAgent: async (_manifest, { signal }) => {
      if (++attempts === 1) return first;
      entered.resolve(signal);
      await release.promise;
      return {
        runId: 'replacement',
        request: () => { dispatched++; },
        close: async reason => {
          closeEntered.resolve(reason);
          await finishClose.promise;
        },
      };
    } });
    const start = (startupAxe = false) => handlers.get('a11y_audit_start')({ manifest: {
      projectRoot: os.tmpdir(), url: 'http://localhost/', startupAxe,
    } });
    assert.equal((await start()).structuredContent.success, true);
    assert.equal((await handlers.get('a11y_audit_close')({ runId: first.runId })).structuredContent.success, true);
    const starting = start(true);
    const signal = await entered.promise;
    const queued = start();
    let disposed = false;
    const closing = server.closeAudit(options).then(() => { disposed = true; });
    assert.equal(signal.aborted, true);
    release.resolve();
    assert.deepEqual(await closeEntered.promise, { ...options, reason: 'interrupted' });
    assert.equal(disposed, false);
    finishClose.resolve();
    await closing;
    assert.equal((await starting).structuredContent.error.code, 'AUDIT_SESSION_START_FAILED');
    assert.equal((await queued).structuredContent.error.code, 'AUDIT_SESSION_ALREADY_STARTED');
    assert.equal(attempts, 2);
    assert.equal(firstCloses, 1);
    assert.equal(dispatched, 0);
  });
}

for (const action of [{action:'wait',ms:1}, {action:'hover',selector:'#target'}, {action:'focus',selector:'#target'}]) {
test(`${action.action}: default MCP EOF drains in-flight and queued requests before live finish`,async t=>{
 const f=await setup(t,false,action),start=(await f.start()).structuredContent;
 const first=f.request(start.runId);await f.entered.promise;
 const second=f.request(start.runId),closing=f.server.closeAudit({reason:'eof'});
 await new Promise(r=>setImmediate(r));assert.equal(f.closed(),0);
 f.release.resolve();
 for(const reply of await Promise.all([first,second]))assert.equal(reply.structuredContent.records[0].success,true);
 assert.equal((await closing).termination.reason,'eof');assert.equal(f.dispatched(),2);
});
test(`${action.action}: explicit MCP interrupt stops live work and prevents queued dispatch`,async t=>{
 const f=await setup(t,false,action),start=(await f.start()).structuredContent;
 const first=f.request(start.runId);await f.entered.promise;
 const second=f.request(start.runId),closing=f.server.closeAudit({reason:'interrupted',signal:'SIGTERM'});
 await Promise.all([first,second]);const receipt=await closing;
 assert.deepEqual(receipt.termination,{reason:'interrupted',signal:'SIGTERM'});
 const report=JSON.parse(await fs.readFile(receipt.sourceAudit.reportPath));
 assert.deepEqual(report.liveSession.termination,receipt.termination);
 assert.ok(f.closed()>0);assert.equal(f.dispatched(),1);
});
test(`${action.action}: MCP EOF while opening cancels startup with cleanup and no dispatch`,async t=>{
 const f=await setup(t,true,action),starting=f.start();await f.launched.promise;
 await f.server.closeAudit({reason:'eof'});
 assert.equal((await starting).structuredContent.success,false);assert.ok(f.closed()>0);assert.equal(f.dispatched(),0);
});

}
