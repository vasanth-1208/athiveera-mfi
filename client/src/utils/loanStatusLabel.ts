/**
 * Formats internal loan delinquency statuses for UI display while keeping
 * backend status values (`LIVE_OD`, `CLOSED_OD`) unchanged.
 */
export function formatLoanStatusLabel(status?: string | null): string {
  const s = String(status || '').trim();
  if (s === 'LIVE_OD') return 'PENDING';
  if (s === 'CLOSED_OD') return 'OVERDUE';
  return s;
}
