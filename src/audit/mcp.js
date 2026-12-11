import { z } from 'zod';
import { readInlineOriginal, INLINE_IMAGE_LIMITS } from './mcp-image.js';
import { AUDIT_PLAYBOOK, AUDIT_PLAYBOOK_TEXT, openAuditAgent, auditAgentRequestSchema, auditAgentManifestSchemaFor, validateAuditRuntimeProfile } from './agent.js';
import { boundAuditResponse, MCP_TEXT_LIMIT } from './projection.js';
import { errorPayload } from './error-details.js';
import { SWEEP_RESERVE_BYTES, SWEEP_VERSION, fitSweep } from './sweep.js';
import { createUntrustedEnvelope, UNTRUSTED_ENVELOPE_RESERVE } from './untrusted.js';
import { dnsCheckBrief } from './navigation.js';
import { createMcpPostSubmit, reportInput, reviewInput } from './mcp-review.js';

const supplementalReply = Symbol('supplementalReply');
const imageOutput = z.enum(['path', 'inline']).optional();

/** Connection-local lifecycle only; all evidence and budget decisions belong to the agent. */
export function registerAuditTools(server, { runtimeProfile, openAgent = openAuditAgent, stdioReview } = {}) {
  const profile = validateAuditRuntimeProfile(runtimeProfile);
  const postSubmit = stdioReview && !profile ? createMcpPostSubmit(stdioReview.reviewerName) : null;
  const connectionClosed = postSubmit && new AbortController();
  const profileGuide = profile ? ' v2: selector-only hover/focus each cost one shared action, including failed/reserved unexecuted actions; reserve the full batch. hover is mouse-assisted; focus is programmatic, never natural Tab or keyboard focus-visible evidence; success is not delivery/confirmation. inspect_many requires explicit selectors and costs N actions; interactive query is forbidden. Shared ledger budget is authoritative; native counters are diagnostic. Every attempt, native/common submit and receipt query costs a call; reserve two calls for native + common submit (three with checkpoint).' : '';
  const requestSchema = profile ? z.discriminatedUnion('tool', auditAgentRequestSchema.options.map(option => option.shape.tool.value === 'step'
    ? option.safeExtend({ actions: option.shape.actions.describe(profileGuide.trim()) }) : option)) : auditAgentRequestSchema;
  const manifestSchema = auditAgentManifestSchemaFor(runtimeProfile);
  let untrusted = createUntrustedEnvelope();
  let agent, sessionController, opening, explicitlyClosed = false, disconnected = false, queue = Promise.resolve();
  const serial = action => {
    const task = queue.then(() => action());
    queue = task.catch(() => {});
    return task;
  };
  const fail = (code, message = 'Audit session or input is invalid for this operation.') => ({ success: false, error: { code, message } });
  // The runId is a connection-local UUID minted by this server, so it is safe to return to the same connection.
  const mismatch = () => fail('AUDIT_RUN_MISMATCH', agent
    ? `runId does not match this connection's audit session. Use runId "${agent.runId}", the runId field of the a11y_audit_start response.`
    : 'No audit session is open on this connection. Call a11y_audit_start first, then pass the runId field of its response.');
  const alreadyStarted = () => {
    const code = 'AUDIT_SESSION_ALREADY_STARTED';
    if (disconnected && (!profile || !agent)) return fail(code, profile
      ? 'This connection can no longer start an audit session; reconnect to start a new one.'
      : 'This connection is closing. Reconnect to start an audit session.');
    if (agent.status === 'open') return fail(code, profile
      ? `A session is already open on this connection. Do not start again; use runId "${agent.runId}" with a11y_audit_request.`
      : `A session is already open on this connection. Use runId "${agent.runId}" with a11y_audit_request or a11y_audit_close.`);
    if (profile) return fail(code, `This connection's session (runId "${agent.runId}") has ended (${agent.status}) and one connection holds one session; reconnect to start a new one.`);
    return fail(code, `Close the previous session (runId "${agent.runId}") with a11y_audit_close before starting another.`);
  };
  // Names fixed by our schemas and validator messages only; never echo received values or unknown keys.
  const inputShape = {
    a11y_audit_start: `Expected {manifest:{projectRoot:<absolute path>, url:<http(s) URL>, optional ${Object.keys(manifestSchema.shape).filter(key => !['projectRoot', 'url', 'actions'].includes(key)).join(', ')}}}. Do not send actions: start without them, then send actions via a11y_audit_request {tool:'step'}. Correct a rejected manifest, then retry a11y_audit_start.`,
    a11y_audit_request: "Expected {runId:<runId from a11y_audit_start>, request:{tool:'step'|'read'|'inventory'|'view'|'checkpoint'|'submit', ...}, optional imageOutput:'path'|'inline'} and no other top-level fields.",
    a11y_audit_close: 'Expected {runId:<runId from a11y_audit_start>} and no other fields.',
    a11y_audit_review: 'Expected {runId, proposalDigest:<reportDigest from the submit response>, independentOfAuditor:true, decisions:[...]} and no other fields.',
    a11y_audit_report: 'Expected {runId, proposalDigest:<reportDigest from the submit response>, reviewDigest:<reviewDigest from a11y_audit_review>, optional page}. An unreviewed proposal has no MCP report; render it locally with the htmlReport command from the submit response (audit-report PROPOSAL.json --out evidence/a11y-report.html).',
  };
  const invalidInput = (name, error) => {
    const issues = error.issues.filter(issue => issue.code !== 'unrecognized_keys').slice(0, 5).map(issue => {
      const where = issue.path.every(part => typeof part === 'number' || /^\w{1,40}$/.test(part)) ? issue.path.join('.') : '';
      return `${where || 'input'}: ${issue.message}`.slice(0, 200);
    });
    const extra = error.issues.some(issue => issue.code === 'unrecognized_keys') ? 'Remove unsupported fields. ' : '';
    return `Invalid ${name} input. ${extra}${issues.length ? `Problems: ${issues.join('; ')}. ` : ''}${inputShape[name]}`.slice(0, 1500);
  };
  const result = async (action, replyEnvelope = () => untrusted) => {
    let value, block;
    try { value = await action(); if (value?.[supplementalReply]) { block = value.block; value = value.metadata; } }
    catch (error) { value = { success: false, error: errorPayload({ code: error.code ?? 'AUDIT_MCP_ERROR', message: error.message ?? String(error), details: error.details, navigation: error.navigation }), ...(profile ? { budget: profile.budget(), complete: false } : {}) }; }
    if (profile) value = { ...value, ...(value?.budget && value.budget.authority !== 'shared-ledger' ? { nativeBudgetDiagnostic: value.budget } : {}), budget: profile.budget() };
    value = boundAuditResponse(value, MCP_TEXT_LIMIT);
    // Additive envelope fields plus page-string markers; the text stays within MCP_TEXT_LIMIT.
    const { structured, text } = replyEnvelope().wrap(value, MCP_TEXT_LIMIT);
    return { content: [{ type: 'text', text }, ...(block && structured.success === true ? [block] : [])], structuredContent: structured, isError: structured.success === false };
  };
  // Catch schema errors inside the bounded handler, rather than letting SDK validation echo untrusted input.
  // List the input side, so fields with defaults are optional, as the handler accepts them.
  const input = schema => ({ '~standard': { version: 1, vendor: 'a11y-bounded-input', validate: value => ({ value }), jsonSchema: { input: options => z.toJSONSchema(schema, { target: options.target, io: 'input' }), output: options => z.toJSONSchema(schema, { target: options.target }) } } });
  const register = (name, description, schema, action) => server.registerTool(name, { description, inputSchema: input(schema) }, (raw, context) => {
    const execute = async stage => {
      const parsed = (name === 'a11y_audit_request' ? z.object({ runId: z.string().max(256), request: z.unknown(), imageOutput }).strict() : schema).safeParse(raw);
      if (!parsed.success) return fail('INVALID_AUDIT_MCP_INPUT', invalidInput(name, parsed.error));
      return action(parsed.data, stage);
    };
    if (!postSubmit) {
      const queued = () => serial(execute);
      return result(() => profile ? profile.runCall(name, raw, queued) : queued());
    }
    const { id, signal } = context.mcpReq;
    const { promise, resolve, reject } = Promise.withResolvers();
    // Return the tool reply to the SDK while keeping later audit calls behind the write or rollback.
    void serial(async () => {
      let pending;
      try {
        const reply = await result(() => signal.aborted ? fail('AUDIT_MCP_CANCELLED') : execute(transition => { pending = transition; }),
          () => pending?.envelope ?? untrusted);
        const ack = reply.structuredContent;
        if (name === 'a11y_audit_request' && ack.tool === 'submit') {
          pending = { commit: () => postSubmit.acknowledge(agent, ack) };
        }
        const sent = pending && ack.success === true && stdioReview.transport.expectReply({
          id, signal: AbortSignal.any([signal, connectionClosed.signal]),
        }, reply);
        resolve(reply);
        if (sent && await sent && !disconnected) {
          pending.commit();
          pending = undefined;
        }
      } catch (error) {
        reject(error);
      } finally {
        await pending?.rollback?.();
      }
    });
    return promise;
  });
  const startDescription = profile
    ? 'Start the one audit session per connection (snapshot, axe; sweeps need startupSweep:true). '
    : 'Start or restart after submit/close (snapshot, axe; sweeps need startupSweep:true). ';
  register('a11y_audit_start', startDescription + AUDIT_PLAYBOOK_TEXT + profileGuide, z.object({ manifest: manifestSchema }).strict(), async ({ manifest }, stage) => {
    if (disconnected || (agent && (profile || (!explicitlyClosed && agent.status !== 'submitted')))) return alreadyStarted();
    const { startupAxe, startupSweep, ...collection } = manifest;
    const controller = opening = new AbortController();
    let opened;
    try {
      if (profile) await profile.reserveActions(1);
      opened = controller.signal.aborted ? null
        : await openAgent(collection, { textLimit: MCP_TEXT_LIMIT, runtimeProfile, signal: controller.signal });
      if (controller.signal.aborted) {
        await opened?.close(controller.signal.reason);
        return fail('AUDIT_SESSION_START_FAILED', 'Startup ended after cancellation.');
      }
    } finally {
      opening = undefined;
    }
    const envelope = agent ? createUntrustedEnvelope() : untrusted;
    const install = () => {
      agent = opened;
      sessionController = controller;
      explicitlyClosed = false;
      untrusted = envelope;
    };
    if (stage) {
      opening = controller;
      stage({ envelope, commit: () => { opening = undefined; install(); postSubmit.clear(); }, rollback: async () => {
        opening = undefined;
        await opened.close(controller.signal.reason).catch(() => { console.error('Audit MCP startup cleanup failed.'); });
      } });
    } else install();
    // One ordinary step, counted once like any other: 1 tool call and 2 actions, which the agent would otherwise have spent on firstRequest.
    const sweeping = Boolean(startupAxe && startupSweep);
    // The start response carries the full DNS check, so the axe page leaves room for it as well as for startup.sweep.
    const dnsBytes = json => json ? Buffer.byteLength(JSON.stringify({ dnsCheck: json })) : 0;
    const startDns = opened.dnsCheck?.() ?? null, dnsRoom = dnsBytes(startDns);
    // The axe page leaves room for startup.sweep; candidates past it page via read view:'axe' as usual.
    const first = startupAxe ? await opened.request({ tool: 'step', actions: [{ action: 'snapshot' }, { action: 'axe' }] }, { reserveBytes: (sweeping ? SWEEP_RESERVE_BYTES : 0) + dnsRoom }) : null;
    // A failed sweep never blocks the start: its error is reported in startup.sweep.error and the session stays open.
    let swept = null;
    if (sweeping) {
      try { swept = await opened.startupSweep(); }
      catch (error) { swept = { success: false, sweep: { version: SWEEP_VERSION, error: errorPayload(error) } }; }
    }
    const progress = swept?.coverage ? swept : first;
    // A check that grew past the room left for it (the startup sweep navigated) is given in brief; the sealed report keeps it in full.
    const latestDns = opened.dnsCheck?.() ?? null;
    const dnsCheck = latestDns && dnsBytes(latestDns) > dnsRoom ? dnsCheckBrief(latestDns) : latestDns;
    const response = sweep => ({ success: true, runId: opened.runId, directory: opened.directory, evidencePolicy: opened.evidencePolicy, budget: opened.budget(),
      ...(dnsCheck ? { dnsCheck } : {}),
      playbook: AUDIT_PLAYBOOK,
      ...(first ? { startup: { ran: 'snapshot + axe', counted: '1 tool call and 2 actions', success: first.success, records: first.records, ...(first.axe ? { axe: first.axe } : {}),
          ...(first.errors?.length ? { errors: first.errors } : {}), ...(first.error ? { error: first.error } : {}),
          ...(sweep ? { sweep } : {}),
          ...(progress?.coverage ? { coverage: progress.coverage } : {}), ...(progress?.suggestedNext ? { suggestedNext: progress.suggestedNext } : {}) } }
        : { firstRequest: { runId: opened.runId, request: { tool: 'step', actions: [{ action: 'snapshot' }, { action: 'axe' }] } } }),
      next: (swept?.next ?? first?.next) ? `${swept?.sweep?.ran?.length ? `startup.sweep already ran ${swept.sweep.ran.join(' and ')} as ordinary records: cite them as evidence and extend them with Enter/Space on specific targets. ` : ''}${swept?.next ?? first.next}`
        : 'Send firstRequest to a11y_audit_request, then follow the playbook; budget is returned with every response.',
      visualAudit: 'requires_reading_original_image', imageOutput: { default: 'path', supported: ['path', 'inline'], inlineTool: 'view', ...INLINE_IMAGE_LIMITS } });
    if (!swept?.sweep) return response(null);
    const room = MCP_TEXT_LIMIT - 512 - UNTRUSTED_ENVELOPE_RESERVE - Buffer.byteLength(JSON.stringify(response({})));
    return response(fitSweep(swept.sweep, room));
  });
  const match = runId => agent && agent.runId === runId;
  register('a11y_audit_request', 'Run step/read/view/checkpoint/submit/inventory. ' + AUDIT_PLAYBOOK_TEXT + profileGuide + ` The MCP text cap is ${MCP_TEXT_LIMIT.toLocaleString('en-US')} UTF-8 bytes. Follow cursors.`, z.object({ runId: z.string().max(256), request: requestSchema, imageOutput }).strict(), async ({ runId, request, imageOutput }) => {
    if (!match(runId)) return mismatch();
    if (imageOutput === 'inline' && request?.tool !== 'view') return fail('INVALID_AUDIT_IMAGE_OUTPUT');
    const value = await agent.request(request);
    if (imageOutput !== 'inline') return value;
    const delivery = { mode: 'inline', delivered: false, ...INLINE_IMAGE_LIMITS };
    if (!value.success) return { ...value, imageOutput: delivery };
    try {
      const { block, dimensions } = await readInlineOriginal(value.image, agent.directory);
      return { [supplementalReply]: true, block, metadata: { ...value,
        imageOutput: { ...delivery, delivered: true, ...dimensions },
        note: 'Original PNG delivered in the MCP image block. Read it before visual claims; delivery is not inspection or review.' } };
    } catch (error) {
      return { ...value, success: false, imageOutput: delivery,
        note: 'No inline image delivered or inspected. Path mode remains available with a local viewer.',
        error: errorPayload(error) };
    }
  });
  register('a11y_audit_close', 'Close collection retaining drafts without automatic submission.', z.object({ runId: z.string().max(256) }).strict(), async ({ runId }) => {
    if (!match(runId)) return mismatch();
    const closed = await agent.close();
    if (closed.success === true) {
      explicitlyClosed = true;
      postSubmit?.clear();
    }
    return closed;
  });
  if (postSubmit) {
    register('a11y_audit_review', 'Save explicit per-finding decisions for this connection’s acknowledged proposal. Review writes require a reviewer configured by the local operator at startup.', reviewInput,
      (args, stage) => postSubmit.review(args, stage));
    register('a11y_audit_report', 'Read a bounded HTML page for an exact review digest returned on this connection. Includes outcomes and evidence IDs.', reportInput,
      async args => ({ [supplementalReply]: true, ...await postSubmit.report(args) }));
  }
  const dispose = options => {
    disconnected = true;
    connectionClosed?.abort();
    postSubmit?.clear();
    // Opening must be cancelled immediately; an open session drains on normal EOF.
    if (opening) {
      opening.abort(options?.reason === 'interrupted' ? options : { reason: 'interrupted' });
      return serial(() => undefined);
    }
    if (options?.reason === 'interrupted' && agent) {
      const closing = agent.close(options);
      sessionController.abort();
      return closing;
    }
    return serial(() => agent?.close(options));
  };
  const close = server.close.bind(server);
  server.close = async () => { await dispose({ reason: 'eof' }); await close(); };
  const previous = server.server.onclose;
  server.server.onclose = () => { void dispose({ reason: 'eof' }).catch(error => { console.error('Audit MCP cleanup failed:', String(error.code ?? 'AUDIT_MCP_CLEANUP_ERROR')); }); previous?.(); };
  server.closeAudit = dispose;
  return { dispose };
}
