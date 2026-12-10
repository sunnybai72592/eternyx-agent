import { getStagingCase, stagingCaseIds } from './basic-staging-cases.mjs';
import { verifyLocalReceipt } from './core.mjs';
import { PROFILE } from './openrouter-mock-transport.mjs';

function checkReport(report, expected) {
  if (report.model !== PROFILE.model || report.provider !== PROFILE.providerSlug ||
      report.objective !== expected.objective) return 'IDENTITY_MISMATCH';
  if (report.verified !== true || report.reason !== null) return 'PROBE_UNVERIFIED';
  if (!Array.isArray(report.reportedCostPerAttempt) || report.reportedCostPerAttempt.length !== 2 ||
      !Array.from(report.reportedCostPerAttempt).every(cost => cost === 0)) return 'COST_UNCONFIRMED';
  const [receipt] = Array.isArray(report.receipts) ? report.receipts : [];
  if (!receipt || report.receipts.length !== 1 || typeof receipt.taskId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(receipt.taskId) ||
      !verifyLocalReceipt({ id: receipt.taskId, tool: expected.toolName, input: expected.input }, receipt)) {
    return 'RECEIPT_MISMATCH';
  }
  if (report.verifiedAnswer !== JSON.stringify(expected.expected)) return 'ANSWER_UNCONFIRMED';
  return 'CONSISTENT';
}

export function reviewBasicStagingReports(reports) {
  if (!Array.isArray(reports) || reports.length > stagingCaseIds.length ||
      reports.some(report => !stagingCaseIds.includes(report?.caseId))) throw Error('INVALID_REPORT_SET');
  const cases = stagingCaseIds.map(caseId => {
    const matches = reports.filter(report => report.caseId === caseId);
    if (!matches.length) return { caseId, status: 'MISSING_REPORT' };
    if (matches.length > 1) return { caseId, status: 'DUPLICATE_REPORT' };
    return { caseId, status: checkReport(matches[0], getStagingCase(caseId)) };
  });
  return { consistent: cases.every(item => item.status === 'CONSISTENT'), cases, providerOriginVerified: false };
}
