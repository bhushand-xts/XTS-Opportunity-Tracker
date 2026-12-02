// Data and formatting used by the Word report. The frontend sends the opportunity exactly as it
// shows it to the signed-in user (the Opportunity details page), so the document never contains
// more than that user can already see. Shapes mirror @xts/api-contracts (OpportunityDetail).

export interface ReportContact { name?: string; title?: string; email?: string; phone?: string; decisionRole?: string; decisionRoleOther?: string }
export interface ReportEstimateRow { id: string; workItem: string; hours: string; people: number; hourlyRate: string }
export interface ReportEstimation {
  total?: string;
  rows: ReportEstimateRow[];
  rates?: { roleCode: string; rate: string; rateType: string; currencyCode?: string }[];
  grid?: {
    phaseIds: number[];
    roleCodes: string[];
    durations: { phaseId: number; weeks: string }[];
    allocations: { phaseId: number; roleCode: string; effort: string }[];
  } | null;
}
export interface ReportEstimationVersion { name?: string; version?: number; createdByName?: string | null; currencyCode?: string }
export interface ReportOpportunity {
  id: string;
  number?: string;
  title?: string;
  currencyCode?: string;
  estimatedValue?: string;
  estimatedValueUsd?: string;
  stageName?: string | null;
  subStageName?: string | null;
  submissionDeadline?: string | null;
  owner?: { name?: string; email?: string } | null;
  form: {
    title?: string;
    estimatedValue?: string;
    estimatedValueUsd?: string;
    serviceLine?: string;
    serviceLineOther?: string;
    leadSource?: string;
    priority?: '' | 'LOW' | 'MEDIUM' | 'HIGH';
    description?: string;
    solicitation: {
      reference?: string; issuingAgency?: string; procurementContact?: string; submissionMethod?: '' | 'PORTAL' | 'EMAIL' | 'PHYSICAL';
      contractTerm?: string; incumbentVendor?: string; preBidMeeting?: '' | 'UNCONFIRMED' | 'YES' | 'NO';
    };
    dates: { questionsDue?: string; submissionDeadline?: string };
    rfp: { type?: 'QUESTIONNAIRE' | 'GENERIC' | null; evaluation?: string; sections: { instructions?: string }[] };
  };
  client?: {
    name?: string; accountTypeName?: string; industryName?: string; website?: string; address?: string; streetAddress?: string;
    country?: string; stateProvince?: string; city?: string; primaryContact?: ReportContact | null; additionalContacts?: ReportContact[];
  } | null;
  responses?: { title?: string; category?: string | null; sourceReference?: string | null; answer?: string }[] | null;
  scope?: { summary?: string; alignment?: { text?: string }[]; risks?: { description?: string; severity?: 'LOW' | 'MEDIUM' | 'HIGH' }[] } | null;
  estimation?: ReportEstimation | null;
}

/** Lead source labels shown on the Opportunity form (same IDs as the frontend). */
export const LEAD_SOURCES = [
  { id: '1', label: 'Inbound' }, { id: '2', label: 'Referral' }, { id: '3', label: 'Outbound' }, { id: '4', label: 'Tender portal' },
  { id: '5', label: 'Partner' }, { id: '6', label: 'RFP / Tender' }, { id: '7', label: 'Direct enquiry' },
];

/** Currency formatting used across the app (e.g. $3,435.00, ₹2,50,000.00). */
export function money(value: string, code: string) {
  try { return new Intl.NumberFormat('en-IN', { style: 'currency', currency: code, maximumFractionDigits: 2 }).format(Number(value)); }
  catch { return `${code} ${new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value))}`; }
}

/** Exact fixed-point cost of one estimate row, rounded to cents (same formula as the Estimate tab). */
export function rowAmount(row: ReportEstimateRow, estimate?: Pick<ReportEstimation, 'rates' | 'grid'>): string {
  const scaled = (v: string) => { if (!/^\d+(\.\d{1,4})?$/.test(v)) throw new Error('Use non-negative decimals with at most four decimal places.'); const [a, b = ''] = v.split('.'); return BigInt(a) * 10000n + BigInt(b.padEnd(4, '0')); };
  if (!Number.isSafeInteger(row.people) || row.people < 1) throw new Error('People must be a positive whole number.');
  const role = estimate?.rates?.find(rate => estimate.grid?.phaseIds.some(id => row.id === `grid-${id}-${rate.roleCode}`));
  const phaseId = role && estimate?.grid?.phaseIds.find(id => row.id === `grid-${id}-${role.roleCode}`);
  const duration = estimate?.grid?.durations.find(item => item.phaseId === phaseId)?.weeks;
  const allocation = estimate?.grid?.allocations.find(item => item.phaseId === phaseId && item.roleCode === role?.roleCode)?.effort;
  const effort = role && duration?.trim() && allocation?.trim() ? scaled(duration) * scaled(allocation) : scaled(row.hours) * BigInt(row.people) * 250n;
  // (Monthly rate / 20) * (Person-weeks * 5), rounded only to cents.
  const divisor = role?.rateType.trim().toLowerCase() === 'monthly' ? 40000000000n : 10000000000n;
  const minor = role ? (scaled(role.rate) * effort + divisor / 2n) / divisor
    : (scaled(row.hours) * scaled(row.hourlyRate) * BigInt(row.people) + 500000n) / 1000000n;
  return `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;
}

/** Validates the minimum structure needed to build the report; returns an error message or null. */
export function reportInputError(value: unknown): string | null {
  const o = value as Partial<ReportOpportunity> | null;
  if (!o || typeof o !== 'object' || typeof o.id !== 'string') return 'Opportunity details are missing.';
  const f = o.form as ReportOpportunity['form'] | undefined;
  if (!f || typeof f !== 'object' || !f.solicitation || !f.dates || !f.rfp || !Array.isArray(f.rfp.sections)) return 'Opportunity details are incomplete.';
  if (o.responses != null && !Array.isArray(o.responses)) return 'Opportunity questions are invalid.';
  if (o.estimation != null && (typeof o.estimation !== 'object' || !Array.isArray(o.estimation.rows))) return 'Opportunity estimation is invalid.';
  return null;
}
