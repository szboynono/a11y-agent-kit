import { z } from 'zod';
import { ToolError } from '../evidence.js';
import { AUDIT_CATALOG, resolveAuditStandard } from './schema.js';
import { expandAxeAdoption, deriveAxeCandidates } from './axe-candidates.js';
import { zodIssueDetails } from './error-details.js';

const criterionIds = new Set([...AUDIT_CATALOG.criteria, ...resolveAuditStandard({ version: '2.2', targetLevel: 'AA' }).criteria].map(criterion => criterion.id));
// Proposal and adjudication inputs share text, identifier and identity limits.
export const auditText = z.string().trim().min(1).max(20000).refine(value => !value.includes('\0'));
export const auditId = auditText.max(300);
/** Bounds for the optional maker notes on a finding: list length and characters per string. */
export const FINDING_NOTE_LIMITS = Object.freeze({ counterevidenceItems: 10, counterevidenceItem: 1000, confidenceRationale: 2000 });
export const auditIdentitySchema = z.object({ name: auditText.max(200), model: auditText.max(300).optional() }).strict();
const findingSchema = z.object({
  id: auditId,
  title: auditText.max(1000),
  criterionId: auditId.refine(value => criterionIds.has(value), 'criterionId must belong to the supported WCAG catalogs.'),
  target: z.object({ evidenceId: auditId, nodeId: auditId }).strict(),
  evidenceIds: z.array(auditId).min(1).max(500),
  observation: auditText,
  reason: auditText,
  applicability: auditText,
  exceptions: auditText,
  scope: auditText,
  method: z.enum(['dom', 'visual', 'keyboard', 'combined', 'screen_reader']).optional(),
  // Both or neither. Validation checks the pair against the retained axe violation.
  source: z.literal('axe').optional(),
  axeCandidateId: auditId.optional(),
  // Optional maker notes, additive and never required: observations that were tried but did not support the claim,
  // and why the maker considers the claim established. No evidence gate, review outcome or count reads them.
  counterevidence: z.array(auditText.max(FINDING_NOTE_LIMITS.counterevidenceItem)).min(1).max(FINDING_NOTE_LIMITS.counterevidenceItems).optional(),
  confidenceRationale: auditText.max(FINDING_NOTE_LIMITS.confidenceRationale).optional(),
}).strict();
const proposalSchema = z.object({ auditor: auditIdentitySchema, findings: z.array(findingSchema).max(1000) }).strict();

export function parseAuditInput(schema, input, code) {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ToolError(code, 'Audit input validation failed.', zodIssueDetails(result.error.issues));
  }
  return result.data;
}

export function retainedNodes(record) {
  return [...(Array.isArray(record.result?.nodes) ? record.result.nodes : []),
    ...(record.result?.element ? [record.result.element] : [])];
}
export function retainedTarget(record, target) {
  return retainedNodes(record).find(node => node.nodeId === target.nodeId && node.documentId === record.after?.documentId);
}

function fail(code, message) { throw new ToolError(code, message); }

/** Strict draft validation against retained records, before any independent review. */
export function validateAuditProposalRecords(input, records, selection) {
  if (!Array.isArray(records)) fail('INVALID_AUDIT_EVIDENCE_REFERENCE', 'Original audit records are required.');
  const standard = resolveAuditStandard(selection);
  const proposal = parseAuditInput(proposalSchema, expandAxeAdoption(input, records, standard).proposal, 'INVALID_AUDIT_PROPOSAL');
  const recordsById = new Map(records.map(record => [record.evidenceId, record]));
  const ids = new Set(), axeByRecord = new Map();
  const selectedIds = new Set(standard.criteria.map(row => row.id));
  for (const finding of proposal.findings) {
    if (!selectedIds.has(finding.criterionId)) fail('INVALID_AUDIT_PROPOSAL', 'Finding is outside the selected WCAG catalog.');
    if (ids.has(finding.id)) fail('DUPLICATE_AUDIT_FINDING', 'Finding identifiers must be unique.');
    ids.add(finding.id);
    if (finding.method === 'screen_reader') fail('UNSUPPORTED_SCREEN_READER_METHOD', 'Real screen reader collection is not implemented; browser ARIA and keyboard records cannot support a screen reader claim.');
    if (new Set(finding.evidenceIds).size !== finding.evidenceIds.length || !finding.evidenceIds.includes(finding.target.evidenceId)) {
      fail('INVALID_AUDIT_EVIDENCE_REFERENCE', 'Each finding must include its target observation once in its unique evidenceIds.');
    }
    for (const evidenceId of finding.evidenceIds) {
      const record = recordsById.get(evidenceId);
      if (!record || record.success !== true) fail('INVALID_AUDIT_EVIDENCE_REFERENCE', 'Only successful observations from this audit run may be referenced.');
    }
    const observed = recordsById.get(finding.target.evidenceId);
    const target = retainedTarget(observed, finding.target);
    if (!target || !target.selector || !observed.after?.stateId || !target.documentId) {
      fail('INVALID_AUDIT_TARGET', 'The target must be a real node in the referenced successful DOM observation, including its original document and state.');
    }
    if ((finding.source === 'axe') !== (finding.axeCandidateId !== undefined)) fail('INVALID_AXE_SOURCE', 'source "axe" and axeCandidateId must be supplied together.');
    if (finding.source === 'axe') {
      if (!axeByRecord.has(observed.evidenceId)) axeByRecord.set(observed.evidenceId, deriveAxeCandidates(observed, standard));
      const candidate = axeByRecord.get(observed.evidenceId).find(row => row.candidateId === finding.axeCandidateId);
      if (!candidate?.adoptable || candidate.nodeId !== finding.target.nodeId || !candidate.criterionIds.includes(finding.criterionId)) {
        fail('INVALID_AXE_SOURCE', 'An axe-sourced finding must match a retained axe violation on its bound target node and one of that rule\'s mapped criteria.');
      }
    }
  }
  return proposal;
}
