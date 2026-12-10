// Each case binds one registered tool to fixed synthetic inputs and a known answer.
const cases = new Map([
  ['sum', { objective: 'Sum [17,-4,9]', toolName: 'math.sum',
    input: { values: [17,-4,9] }, expected: { sum: 22 } }],
  ['summary', { objective: 'Summarize [8,-3,8,0]', toolName: 'math.summary',
    input: { values: [8,-3,8,0] }, expected: { count: 4, sum: 13, min: -3, max: 8 } }],
  ['columns', { objective: 'Total columns [[7,-4],[0,9],[-2,1]]', toolName: 'data.columnTotals',
    input: { rows: [[7,-4],[0,9],[-2,1]] }, expected: { rowCount: 3, totals: [5,6] } }]
]);

export const stagingCaseIds = Object.freeze([...cases.keys()]);

export function getStagingCase(caseId) {
  if (!cases.has(caseId)) throw Error('UNKNOWN_STAGING_CASE');
  return structuredClone(cases.get(caseId));
}
