import path from 'node:path';
import { z } from 'zod';
import { ToolError } from '../evidence.js';
import { auditReviewDecisionsSchema, auditReviewerNameSchema, checkBoundAudit, reviewBoundAudit } from './review.js';
import { BOUNDED_REPORT_LIMITS, mcpReportPageCount, renderMcpAuditReportHtml } from './report-html.js';

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const submissionInput = { runId: z.uuid(), proposalDigest: digest };
export const reviewInput = z.strictObject({ ...submissionInput, independentOfAuditor: z.literal(true), decisions: auditReviewDecisionsSchema });
export const reportInput = z.strictObject({ ...submissionInput, reviewDigest: digest, page: z.int().min(1).optional() });

export function parseMcpReviewerName(name) {
  if (name === undefined) return undefined;
  const parsed = auditReviewerNameSchema.safeParse(name);
  if (!parsed.success) throw new ToolError('INVALID_MCP_REVIEWER', 'A11Y_MCP_REVIEWER must be a nonempty reviewer name of at most 200 characters.');
  return parsed.data;
}

const failure = (code, message) => ({ success: false, error: { code, message } });
const safeCode = (code, fallback) => typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : fallback;
const summary = review => ({ success: true, runId: review.runId, proposalDigest: review.sourceProposal.reportDigest,
  reviewDigest: review.reportDigest, status: review.status, counts: review.counts, reviewProgress: review.reviewProgress,
  wholeCriteriaAssessed: 0, conformanceStatus: 'not_assessed', independence: review.independence, pages: mcpReportPageCount(review) });

export function createMcpPostSubmit(reviewerName) {
  let submission;
  const revisions = new Map();
  const clear = () => { submission = undefined; revisions.clear(); };
  const acknowledge = (agent, ack) => {
    if (agent?.status !== 'submitted' || ack.success !== true || ack.tool !== 'submit' || ack.runId !== agent.runId ||
        ack.delivery?.submission !== 'submitted') return;
    const proposalPath = ack.proposalReportPath, collectionPath = ack.sourceAudit?.reportPath;
    if (![proposalPath, collectionPath].every(file => typeof file === 'string' && path.dirname(file) === agent.directory) ||
        !digest.safeParse(ack.reportDigest).success || !digest.safeParse(ack.sourceAudit.reportDigest).success) return;
    const runId = agent.runId, proposalDigest = ack.reportDigest;
    submission = { runId, proposalPath, proposalDigest, bindings: new Map([
      [proposalPath, { kind: 'audit-proposal', runId, reportDigest: proposalDigest }],
      [collectionPath, { kind: 'audit', runId, reportDigest: ack.sourceAudit.reportDigest }],
    ]) };
  };
  const matches = input => submission?.runId === input.runId && submission.proposalDigest === input.proposalDigest;
  const missingSubmission = () => failure('AUDIT_SUBMISSION_NOT_AUTHORIZED', 'Use the run ID and proposal digest from a successful submit on this connection.');

  const review = async (input, stage) => {
    if (!matches(input)) return missingSubmission();
    if (reviewerName === undefined) return failure('AUDIT_MCP_REVIEW_DISABLED', 'Review over MCP is off: the local operator must start serve with the A11Y_MCP_REVIEWER environment variable set to the reviewer name. Without it, render the submitted proposal locally with the htmlReport command from the submit response (audit-report PROPOSAL.json --out evidence/a11y-report.html).');
    const authorized = submission;
    const { runId, proposalPath, bindings } = authorized;
    try {
      const saved = await reviewBoundAudit(proposalPath, {
        reviewer: { name: reviewerName, independentOfAuditor: input.independentOfAuditor }, decisions: input.decisions,
      }, bindings, () => submission === authorized);
      if (submission !== authorized) return missingSubmission();
      stage({ commit: () => revisions.set(saved.reportDigest, { path: saved.reportPath, runId, kind: 'audit-review', reportDigest: saved.reportDigest,
        pages: mcpReportPageCount(saved) }) });
      return summary(saved);
    } catch (error) {
      return failure(safeCode(error.code, 'AUDIT_MCP_REVIEW_FAILED'), 'The review could not be saved. Check the decisions and the original evidence locally.');
    }
  };

  const report = async input => {
    if (!matches(input)) return { metadata: missingSubmission() };
    const authorized = submission;
    const revision = revisions.get(input.reviewDigest);
    if (!revision) return { metadata: failure('AUDIT_REVIEW_NOT_AUTHORIZED', reviewerName === undefined
      ? 'Use an exact review digest returned on this connection for this submission. Review over MCP is off on this server (A11Y_MCP_REVIEWER is not set), so none exists; render the submitted proposal locally with the htmlReport command from the submit response.'
      : 'Use an exact review digest returned on this connection for this submission.') };
    const page = input.page ?? 1;
    if (page > revision.pages) return { metadata: failure('AUDIT_REPORT_PAGE_OUT_OF_RANGE', 'The requested page is outside this review report.') };
    try {
      const bindings = new Map(authorized.bindings).set(revision.path, revision);
      const checked = await checkBoundAudit(revision.path, bindings);
      if (submission !== authorized) return { metadata: missingSubmission() };
      if (checked.status !== 'current') return { metadata: failure(safeCode(checked.errors[0]?.code, 'AUDIT_MCP_REPORT_INVALID'), 'The authorized review or its evidence could not be verified.') };
      const html = renderMcpAuditReportHtml(checked.report, page);
      const bytes = Buffer.byteLength(html);
      if (bytes > BOUNDED_REPORT_LIMITS.bytes) return { metadata: failure('AUDIT_MCP_REPORT_TOO_LARGE', 'The report page exceeds the HTML delivery limit.') };
      const uri = `a11y-audit://report/${input.runId}/${input.reviewDigest}?page=${page}`;
      return { metadata: { ...summary(checked.report), page, bytes, uri }, block: { type: 'resource', resource: { uri, mimeType: 'text/html', text: html } } };
    } catch (error) {
      return { metadata: failure(safeCode(error.code, 'AUDIT_MCP_REPORT_FAILED'), 'The authorized report could not be rendered.') };
    }
  };
  return { acknowledge, clear, review, report };
}
