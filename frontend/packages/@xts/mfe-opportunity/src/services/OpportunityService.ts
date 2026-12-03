import { createContext, useContext } from 'react';
import { SAVE_OPPORTUNITY_ANSWER, SAVE_OPPORTUNITY_ESTIMATION, SAVE_OPPORTUNITY_SCOPE, GET_ESTIMATION_VERSIONS, GET_ESTIMATION_VERSION, SAVE_ESTIMATION_VERSION, UPDATE_ESTIMATION_RATES } from './opportunity.queries';
import { GET_OPPORTUNITY_OWNER_DIRECTORY, type OwnerDirectoryData } from './userDirectory.queries';
import { randomUUID } from '../lib/uuid';
import { mapOwnerDirectory } from './useOwnerDirectory';
import { getApolloClient } from '@xts/api-client';
import type { Action, AssessmentSection, ClientDraft, DecisionCommand, DirectoryUser, Estimation, EstimationVersion, ListFilter, OpportunityClient, OpportunityDetail, OpportunityLookups, OpportunitySummary, Page, ResponseCommand, SaveCommand, Scope, SourceDocument, VersionCommand } from '@xts/api-contracts';
import { CREATE_OPPORTUNITY_CLIENT, UPDATE_OPPORTUNITY_CLIENT, GET_CLIENT_CREATE_ACCESS, CREATE_OPPORTUNITY, GET_OPPORTUNITY, GET_OPPORTUNITY_LOOKUPS, LIST_OPPORTUNITIES, LIST_OPPORTUNITY_CLIENTS, UPDATE_OPPORTUNITY, TRANSITION_OPPORTUNITY, GET_HOLD_REASON_CODES, GET_NEGOTIATION_REASON_CODES } from './opportunity.queries';

// The opportunity service's own base URL (its direct REST endpoints, not the
// gateway) — used below for document upload/download. Overridable via
// frontend/.env's OPPORTUNITY_SERVICE_URL (see frontend/.env.example),
// injected at build time by webpack the same way GRAPHQL_API_URL is.
const OPPORTUNITY_SERVICE_URL = process.env.OPPORTUNITY_SERVICE_URL || 'http://localhost:4003';

async function loadWorkflowReasons(negotiation: boolean): Promise<HoldReasonOption[]> {
  const { data } = await getApolloClient().query<{ reasonCodesList: ({ id: number; reasonName: string; description: string | null; displayOrder: number | null; isActive: boolean; isNegotiationReason?: boolean } | null)[] | null }>({
    query: negotiation ? GET_NEGOTIATION_REASON_CODES : GET_HOLD_REASON_CODES, fetchPolicy: 'network-only', errorPolicy: 'none',
  });
  if (!Array.isArray(data.reasonCodesList)) throw new Error((negotiation ? 'Negotiation' : 'Hold') + ' reasons could not be loaded. Please retry.');
  return data.reasonCodesList.filter((reason): reason is NonNullable<typeof reason> => reason != null && reason.isActive === true && Number.isSafeInteger(reason.id) && reason.id > 0 && Boolean(reason.reasonName.trim()) && (negotiation ? reason.isNegotiationReason === true : reason.isNegotiationReason !== true))
    .sort((a, b) => (a.displayOrder ?? Infinity) - (b.displayOrder ?? Infinity) || a.reasonName.localeCompare(b.reasonName) || a.id - b.id)
    .map(reason => ({ id: reason.id, name: reason.reasonName, description: reason.description }));
}

export class IntegrationUnavailable extends Error {
  readonly code = 'INTEGRATION_UNAVAILABLE';
  constructor(capability: string) { super(`${capability} is not available yet. Your work has not been saved. Please try again once this service is connected.`); }
}
/** Service methods return persisted server state. Never return optimistic/fake success. */
export interface HoldReasonOption { id: number; name: string; description: string | null; }
export interface OpportunityService {
  globalActions(): Promise<Action[]>;
  list(filter: ListFilter, signal?: AbortSignal): Promise<Page<OpportunitySummary>>;
  detail(id: string, signal?: AbortSignal, mode?: 'WORK' | 'DETAILS' | 'REVIEW'): Promise<OpportunityDetail>;
  save(command: SaveCommand): Promise<OpportunityDetail>;
  lookups(): Promise<OpportunityLookups>;
  clients(search: string, after: string | null, signal?: AbortSignal): Promise<Page<OpportunityClient>>;
  saveClient(input: { id: string | null; expectedRevision: number | null; idempotencyKey: string; form: ClientDraft }): Promise<OpportunityClient>;
  eligibleUsers(input: { opportunityId: string | null; purpose: 'OWNER' | 'REVIEWER' | 'SALES_REVIEWER' | 'GATE1_APPROVER'; search: string; after: string | null }, signal?: AbortSignal): Promise<Page<DirectoryUser>>;
  upload(command: VersionCommand, file: File, attachment?: boolean): Promise<SourceDocument>;
  listDocuments(opportunityId: string): Promise<SourceDocument[]>;
  uploadAttachment(opportunityId: string, file: File, documentTitle?: string): Promise<SourceDocument>;
  deleteDocument(opportunityId: string, document: SourceDocument): Promise<void>;
  download(opportunityId: string | null, document: SourceDocument): Promise<Blob>;
  /** The complete opportunity as a Word document, built by the opportunity service. */
  opportunityReport?(opportunity: OpportunityDetail, estimationVersion: EstimationVersion | null): Promise<{ blob: Blob; fileName: string | null }>;
  extract(command: VersionCommand & { documentId: string }): Promise<OpportunityDetail>;
  extractionStatus(opportunityId: string, jobId: string, signal?: AbortSignal): Promise<OpportunityDetail>;
  estimationVersion?(opportunityId: string, estimationId: string): Promise<EstimationVersion>;
  estimationVersions?(opportunityId: string): Promise<EstimationVersion[]>;
  saveEstimationVersion?(command: VersionCommand & { estimation: Estimation; name: string; sourceVersionId?: string; sourceRevision?: number }): Promise<{ version: EstimationVersion; opportunity: OpportunityDetail }>;
  updateEstimationRates?(command: { opportunityId: string; estimationId: string; revision: number; rates: { roleCode: string; rate: string }[] }): Promise<{ version: EstimationVersion; opportunity: OpportunityDetail }>;
  saveEstimation(command: VersionCommand & { estimation: Estimation }): Promise<OpportunityDetail>;
  saveScope(command: VersionCommand & { scope: Scope; section?: AssessmentSection }): Promise<OpportunityDetail>;
  assign(command: ResponseCommand & { ownerId: string; reviewerId: string; dueDate: string }): Promise<OpportunityDetail>;
  answer(command: ResponseCommand & { answer: string; submit: boolean }): Promise<OpportunityDetail>;
  reviewAnswer(command: ResponseCommand & { approved: boolean; reason: string; submittedRevision: number }): Promise<OpportunityDetail>;
  decide(command: DecisionCommand): Promise<OpportunityDetail>;
  holdReasons?(): Promise<HoldReasonOption[]>;
  negotiationReasons?(): Promise<HoldReasonOption[]>;
}

async function unavailable(capability: string): Promise<never> { throw new IntegrationUnavailable(capability); }

import { DECISION_ROLE_IDS, SERVICE_LINES } from '../lib/opportunityOptions';

interface BackendContact { fullName: string; titleRole: string; email: string; phone: string; roleInDecision: number | null; roleInDecisionOther?: string | null; }
interface BackendCurrency { currencyId: number; currencyCode: string; currencySymbol?: string; }
interface BackendOpportunity {
  responses?: { id: string; title: string; category: string | null; answer: string; revision: number; allowedActions: Action[] }[];
  createdDt?: string | null;
  stageHistory?: { id: string; stageId: number; stageName?: string | null; subStageId: number; subStageName?: string | null; reachedAt: string; updatedBy?: number | null; comment?: string | null }[];
  estimation?: Estimation | null;
  scope?: Scope | null;
  allowedActions?: Action[];
  opportunityId: number; opportunityNumber: string | null; opportunityName: string | null;
  sourceTypeId: number | null; clientId: number | null; stageId: number | null; subStageId: number | null; stageName?: string | null; subStageName?: string | null;
  ownerId: number | null; createdBy?: number | null; assignedTo: number | null; priority: string | null; serviceLine: string | null;
  solicitationNumber: string | null; issuingAgency: string | null; procurementContact: string | null;
  queDueDate: string | null; submissionMethod: string | null; contractTerm: string | null; incumbentVendor: string | null;
  preBidMeeting: number | null; documentType: string | null; fileName: string | null; filePath: string | null;
  evaluationBasis: string | null; opportunityDescription: string | null; leadReceivedDate: string | null;
  proposalDueDate: string | null; estimatedValue: number | null; estimatedValueUsd?: number | null; currencyId: number | null; rfpType: number | null;
  workflowComment: string | null; workflowReasonCodeId?: number | null; clientName: string | null; accountTypeId?: number | null; accountType: string | null; industryId?: number | null; sector: string | null;
  website: string | null; city: string | null; state: string | null; country: string | null; streetAddress: string | null;
  contacts: BackendContact[]; proposalQuestions: string[]; proposalQuestionIds: (number | null)[]; proposalQuestionCategories: (string | null)[];
  proposalQuestionnaireTypeIds?: (number | null)[];
}
interface BackendClient {
  clientId: number; clientName: string; accountTypeId?: number | null; accountType: string | null; industryId?: number | null; sector: string | null; website: string | null;
  city: string | null; state: string | null; country: string | null; streetAddress: string | null; contacts: BackendContact[];
}

/** Tells the app shell to refresh the "My Pending Work" count after a workflow change. */
export const PENDING_WORK_CHANGED_EVENT = 'xts:pending-work-changed';
function notifyPendingWorkChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PENDING_WORK_CHANGED_EVENT));
}
function page<T>(nodes: T[]): Page<T> { return { nodes, totalCount: nodes.length, endCursor: null, hasNextPage: false }; }
function user(id: number | null | undefined, directory: DirectoryUser[]): DirectoryUser | null {
  return id ? directory.find(entry => entry.id === String(id)) ?? { id: String(id), name: 'User details unavailable', email: '', roles: [], active: false } : null;
}

async function opportunityUsers(): Promise<DirectoryUser[]> {
  const { data } = await getApolloClient().query<OwnerDirectoryData>({ query: GET_OPPORTUNITY_OWNER_DIRECTORY, fetchPolicy: 'network-only', errorPolicy: 'none' });
  return mapOwnerDirectory(data);
}
function priority(value: string | null): OpportunitySummary['priority'] {
  const key = (value || 'MEDIUM').toUpperCase();
  return key === 'LOW' || key === 'HIGH' ? key : 'MEDIUM';
}
function rfpType(value: number | null): OpportunitySummary['rfpType'] {
  return value === 1 ? 'QUESTIONNAIRE' : value === 2 ? 'GENERIC' : null;
}
function submissionMethod(value: string | null) {
  const key = (value || 'PORTAL').toUpperCase();
  return key === 'EMAIL' || key === 'PHYSICAL' ? key : 'PORTAL';
}
function preBidMeeting(value: number | null) {
  return value === 1 ? 'YES' : value === 2 ? 'NO' : 'UNCONFIRMED';
}
function preBidMeetingId(value: string) {
  return value === 'YES' ? 1 : value === 'NO' ? 2 : null;
}
function state(o: BackendOpportunity): OpportunitySummary['state'] {
  if (o.stageId === 5 || o.subStageId === 10) return 'GATE1_GO';
  if (o.stageId === 3 || o.subStageId === 7) return 'IN_PROGRESS';
  if (o.stageId === 2) return 'GATE1_PENDING';
  if (o.stageId === 1 && o.subStageId === 2) return 'PREPARATION_PENDING';
  return 'SALES_REVIEW';
}
function actions(o: BackendOpportunity): Action[] {
  return o.allowedActions ?? [];
}
function mapContact(contact: BackendContact, id?: string) {
  const roles = Object.fromEntries(Object.entries(DECISION_ROLE_IDS).map(([label, id]) => [id, label]));
  return { id, name: contact.fullName ?? '', title: contact.titleRole ?? '', email: contact.email ?? '', phone: contact.phone ?? '', decisionRole: contact.roleInDecision == null ? '' : roles[contact.roleInDecision] ?? 'Unknown role', decisionRoleOther: contact.roleInDecisionOther ?? '' };
}
function mapClient(c: BackendClient): OpportunityClient {
  const [primary, ...additional] = c.contacts ?? [];
  return {
    id: String(c.clientId), revision: 1, name: c.clientName ?? '', relationship: '', accountTypeId: c.accountTypeId != null ? String(c.accountTypeId) : c.accountType ?? '',
    industryId: c.industryId != null ? String(c.industryId) : c.sector ?? '', website: c.website ?? '', address: c.streetAddress ?? '', country: c.country ?? '',
    stateProvince: c.state ?? '', city: c.city ?? '', streetAddress: c.streetAddress ?? '',
    primaryContact: primary ? mapContact(primary, `${c.clientId}-primary`) : { name: '', title: '', email: '', phone: '', decisionRole: '' },
    additionalContacts: additional.map((contact, index) => mapContact(contact, `${c.clientId}-${index + 1}`)),
    accountTypeName: c.accountType ?? '', industryName: c.sector ?? '', allowedActions: [],
  };
}
function mapOpportunity(o: BackendOpportunity, directory: DirectoryUser[], currencyCode: string, currencySymbol?: string): OpportunityDetail {
  const currentState = state(o);
  const owner = user(o.ownerId, directory);
  const client = o.clientId ? mapClient({
    clientId: o.clientId, clientName: o.clientName ?? '', accountTypeId: o.accountTypeId, accountType: o.accountType, industryId: o.industryId, sector: o.sector, website: o.website,
    city: o.city, state: o.state, country: o.country, streetAddress: o.streetAddress, contacts: o.contacts ?? [],
  }) : null;
  const questions = (o.proposalQuestions ?? []).map((text, index) => ({
    id: `question-${o.proposalQuestionIds?.[index] ?? index + 1}`,
    masterQuestionId: o.proposalQuestionIds?.[index] ?? null,
    text, sourceReference: '', validated: true, category: o.proposalQuestionCategories?.[index] ?? 'Other',
  })).filter(q => q.text.trim()); // Empty question boxes are never shown again.
  return {
    id: String(o.opportunityId), number: o.opportunityNumber ?? String(o.opportunityId), title: o.opportunityName ?? '',
    estimatedValue: String(o.estimatedValue ?? ''), estimatedValueUsd: String(o.estimatedValueUsd ?? ''), currencyCode, currencySymbol, clientName: o.clientName, owner, createdBy: user(o.createdBy, directory), priority: priority(o.priority),
    state: currentState, stageId: o.stageId ?? null, subStageId: o.subStageId ?? null, stageName: o.stageName ?? null, subStageName: o.subStageName ?? null, holdReasonCodeId: o.workflowReasonCodeId ?? null, rfpType: rfpType(o.rfpType), submissionDeadline: o.proposalDueDate, revision: 1,
    packageRevision: null, allowedActions: actions(o),
    createdDt: o.createdDt ?? null, stageHistory: (o.stageHistory ?? []).map(event => ({
      id: event.id, stageId: event.stageId, stageName: event.stageName ?? null, subStageId: event.subStageId, subStageName: event.subStageName ?? null, reachedAt: event.reachedAt,
      comment: event.comment, actor: user(event.updatedBy, directory),
    })),
    form: {
      title: o.opportunityName ?? '', estimatedValue: String(o.estimatedValue ?? ''), estimatedValueUsd: String(o.estimatedValueUsd ?? ''), serviceLineOther: o.serviceLine && !SERVICE_LINES.includes(o.serviceLine) ? o.serviceLine : '', currencyId: String(o.currencyId ?? ''),
      serviceLine: o.serviceLine && !SERVICE_LINES.includes(o.serviceLine) ? 'Other' : o.serviceLine ?? '', leadSource: String(o.sourceTypeId ?? ''), ownerId: String(o.ownerId ?? ''),
      priority: priority(o.priority), description: o.opportunityDescription ?? '', clientId: o.clientId ? String(o.clientId) : null,
      solicitation: {
        reference: o.solicitationNumber ?? '', version: '', issuingAgency: o.issuingAgency ?? '', procurementContact: o.procurementContact ?? '',
        submissionMethod: submissionMethod(o.submissionMethod), vendorDemo: 'UNCONFIRMED', portalUrl: '', submissionEmail: '',
        deliveryInstructions: '', contractTerm: o.contractTerm ?? '', incumbentVendor: o.incumbentVendor ?? '',
        preBidMeeting: preBidMeeting(o.preBidMeeting), submissionTimezone: 'Asia/Kolkata',
      },
      dates: { issueDate: o.leadReceivedDate ?? '', questionsDue: o.queDueDate ?? '', proposalDue: o.proposalDueDate ?? '', submissionDeadline: o.proposalDueDate ?? '', additionalDeadline: '', additionalDeadlineLabel: '' },
      context: { instructions: '', submissionRequirements: '', opportunityOverview: o.opportunityDescription ?? '', scopeOfWork: '', requirements: '', notes: o.workflowComment ?? '' },
      rfp: { type: rfpType(o.rfpType), questionnaireTypeId: o.rfpType === 1 ? o.proposalQuestionnaireTypeIds?.find((id): id is 1 | 2 => id === 1 || id === 2) ?? null : null, source: o.fileName ? { id: o.filePath ?? o.fileName, name: o.fileName, storagePath: o.filePath ?? undefined, downloadUrl: null } : null, extraction: null, questions: questions.filter(q => q.masterQuestionId === null), sections: questions.filter(q => q.masterQuestionId !== null).map(q => ({ key: String(q.masterQuestionId), instructions: q.text })), outputFormat: 'PDF', evaluation: o.evaluationBasis ?? '' },
    },
    client, visibleModules: o.stageId != null && o.stageId >= 3 || o.estimation || actions(o).includes('EDIT_ESTIMATION') ? ['overview', 'scope', 'estimation', 'activity'] : ['overview', 'activity'],
    responses: (o.responses ?? []).map(response => ({
      id: String(response.id), title: response.title, sourceValidated: true, sourceReference: response.category, category: response.category,
      owner: null, reviewer: null, dueDate: null, answer: response.answer, revision: response.revision,
      state: response.answer.trim() ? 'DRAFT' : 'UNASSIGNED', submittedRevision: null, approvedRevision: null,
      reviewComment: null, allowedActions: response.allowedActions,
    })), estimation: o.estimation ?? null, scope: o.scope ?? null,
    activity: [], responsible: user(o.assignedTo, directory) ?? owner, approvalAssignees: o.assignedTo ? [user(o.assignedTo, directory)!] : [],
    readiness: { ready: true, issues: [] }, salesRecommendation: null,
  };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function saveInput(command: SaveCommand) {
  const form = command.form;
  const questionnaireTypeId = form.rfp.type === 'QUESTIONNAIRE' ? form.rfp.questionnaireTypeId ?? 1 : null;
  return {
    proposalQuestionSelections: [...form.rfp.sections.map(s => ({ questionId: Number(s.key), question: s.instructions, category: 'Other', questionnaireTypeId })), ...form.rfp.questions.filter(q => q.text.trim()).map(q => ({ questionId: q.masterQuestionId ?? null, question: q.text, category: q.category ?? 'Other', questionnaireTypeId }))],
    clientId: form.clientId ? Number(form.clientId) : null,
    opportunityDescription: form.description || null,
    contractTerm: form.rfp.type === 'QUESTIONNAIRE' ? form.solicitation.contractTerm || null : null,
    incumbentVendor: form.rfp.type === 'QUESTIONNAIRE' ? form.solicitation.incumbentVendor || null : null,
    preBidMeeting: form.rfp.type === 'QUESTIONNAIRE' ? preBidMeetingId(form.solicitation.preBidMeeting) : null,
    leadReceivedDate: form.dates.issueDate || null,
    opportunityName: form.title,
    ownerId: Number(form.ownerId),
    currencyId: Number(form.currencyId),
    estimatedValue: Number(form.estimatedValue),
    estimatedValueUsd: form.estimatedValueUsd?.trim() ? Number(form.estimatedValueUsd) : null,
    sourceTypeId: Number(form.leadSource) || 1,
    opportunityTypeId: form.rfp.type === 'QUESTIONNAIRE' ? 1 : 2,
    rfpType: form.rfp.type === 'QUESTIONNAIRE' ? 1 : 2,
    priority: form.priority,
    serviceLine: form.serviceLine === 'Other' ? form.serviceLineOther?.trim() : form.serviceLine,
    solicitationNumber: form.solicitation.reference,
    issuingAgency: form.solicitation.issuingAgency,
    procurementContact: form.solicitation.procurementContact || null,
    queDueDate: form.dates.questionsDue || null,
    proposalDueDate: form.dates.submissionDeadline || form.dates.proposalDue || null,
    submissionMethod: form.solicitation.submissionMethod,
    fileName: form.rfp.source?.name ?? null,
    filePath: form.rfp.source?.storagePath ?? null,
    documentType: form.rfp.source?.name ? 'SOURCE' : null,
    // Only an uploaded document has a UUID; a reloaded record's source id is its file
    // name, so leave the field out (no change) rather than detaching the existing link.
    sourceDocumentId: !form.rfp.source ? null : UUID.test(form.rfp.source.id) ? form.rfp.source.id : undefined,
    evaluationBasis: form.rfp.evaluation || null,
  };
}

/** Production boundary: implemented operations use the authenticated gateway.
 * Capabilities without a production API fail closed. Never fall back to a mock.
 */
export const productionOpportunityService: OpportunityService = {
  async globalActions() {
    const { data } = await getApolloClient().query<{ opportunityClientCreateAllowed: boolean; opportunityClientUpdateAllowed: boolean }>({ query: GET_CLIENT_CREATE_ACCESS, fetchPolicy: 'network-only', errorPolicy: 'none' });
    const actions: Action[] = [];
    if (data.opportunityClientCreateAllowed) actions.push('CLIENT_CREATE');
    if (data.opportunityClientUpdateAllowed) actions.push('CLIENT_UPDATE');
    return actions;
  },
  async list(filter) {
    const { data } = await getApolloClient().query<{ opportunities: BackendOpportunity[]; currencies?: BackendCurrency[] }>({ query: LIST_OPPORTUNITIES, variables: { queue: filter.queue }, fetchPolicy: 'network-only', errorPolicy: 'none' });
    const q = filter.search.trim().toLowerCase();
    const directory = await opportunityUsers();
    return page(data.opportunities.map(o => {
      const currency = data.currencies?.find(currency => currency.currencyId === o.currencyId);
      return mapOpportunity(o, directory, currency?.currencyCode ?? '', currency?.currencySymbol);
    }).filter(o => !q || `${o.title} ${o.clientName ?? ''} ${o.number}`.toLowerCase().includes(q)));
  },
  async detail(id) {
    const { data } = await getApolloClient().query<{ opportunity: BackendOpportunity | null; currencies?: BackendCurrency[] }>({ query: GET_OPPORTUNITY, variables: { opportunityId: Number(id) }, fetchPolicy: 'network-only', errorPolicy: 'none' });
    if (!data.opportunity) throw new Error('Opportunity not found.');
    const currency = data.currencies?.find(currency => currency.currencyId === data.opportunity!.currencyId);
    return mapOpportunity(data.opportunity, await opportunityUsers(), currency?.currencyCode ?? '', currency?.currencySymbol);
  },
  async save(command) {
    const client = getApolloClient();
    if (command.id) {
      const { data } = await client.mutate<{ updateOpportunity: BackendOpportunity }>({ mutation: UPDATE_OPPORTUNITY, variables: { opportunityId: Number(command.id), input: saveInput(command) } });
      if (!data?.updateOpportunity) throw new Error('Opportunity was not saved.');
      notifyPendingWorkChanged(); // saving corrections can send it back for review
      return productionOpportunityService.detail(command.id);
    }
    const { data } = await client.mutate<{ createOpportunity: BackendOpportunity }>({ mutation: CREATE_OPPORTUNITY, variables: { input: saveInput(command) } });
    if (!data?.createOpportunity) throw new Error('Opportunity was not created.');
    notifyPendingWorkChanged();
    return productionOpportunityService.detail(String(data.createOpportunity.opportunityId));
  },
  async clients(search) {
    const { data } = await getApolloClient().query<{ opportunityClients: BackendClient[] }>({ query: LIST_OPPORTUNITY_CLIENTS, fetchPolicy: 'network-only' });
    const q = search.trim().toLowerCase();
    return page(data.opportunityClients.map(mapClient).filter(c => !q || `${c.name} ${c.primaryContact.name} ${c.primaryContact.email}`.toLowerCase().includes(q)));
  },
  async saveClient(command) {
    const form = command.form;
    const accountTypeId = Number(form.accountTypeId);
    const industryId = Number(form.industryId);
    if (!Number.isInteger(accountTypeId) || accountTypeId <= 0 || !Number.isInteger(industryId) || industryId <= 0) throw new Error('Select a valid account type and sector / industry.');
    const roles = DECISION_ROLE_IDS;
    const contacts = [form.primaryContact, ...form.additionalContacts].map(contact => ({
      fullName: contact.name, titleRole: contact.title, email: contact.email, phone: contact.phone,
      roleInDecision: roles[contact.decisionRole] ?? Number(contact.decisionRole),
      roleInDecisionOther: contact.decisionRole === 'Other' ? contact.decisionRoleOther?.trim() : null,
    }));
    const { data } = await getApolloClient().mutate<{ createOpportunityClient?: BackendClient; updateOpportunityClient?: BackendClient }>({
      mutation: command.id ? UPDATE_OPPORTUNITY_CLIENT : CREATE_OPPORTUNITY_CLIENT, variables: {
        ...(command.id ? { clientId: Number(command.id) } : {}),
        client: { clientName: form.name, accountTypeId, industryId, website: form.website || null, city: form.city,
          state: form.stateProvince, country: form.country, streetAddress: form.streetAddress || form.address || null },
        contacts,
      }, errorPolicy: 'none',
    });
    const saved = command.id ? data?.updateOpportunityClient : data?.createOpportunityClient;
    if (!saved) throw new Error('Client was not saved.');
    return mapClient(saved);
  },
  eligibleUsers: () => unavailable('Eligible user directory'),
  async upload(command, file, attachment = false): Promise<SourceDocument> {
    if (!/\.(pdf|docx?|txt|xlsx?)$/i.test(file.name) || file.size === 0 || file.size > 25 * 1024 * 1024) {
      throw new Error('Choose a non-empty PDF, Word, Excel or text document up to 25 MB.');
    }
    let token: unknown;
    try {
      const auth = JSON.parse(localStorage.getItem('authState') ?? '{}');
      token = auth?.session?.token;
    } catch {
      throw new Error('Please sign in again.');
    }
    if (typeof token !== 'string' || !token) throw new Error('Please sign in before uploading.');
    const body = new FormData();
    body.append('file', file);
    const query = new URLSearchParams();
    if (command.opportunityId) query.set('opportunityId', command.opportunityId);
    if (attachment) query.set('attachment', '1');
    const queryString = query.toString();
    const opportunityQuery = queryString ? `?${queryString}` : '';
    const response = await fetch(`${OPPORTUNITY_SERVICE_URL}/documents/upload${opportunityQuery}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body,
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = result && typeof result === 'object' && 'message' in result ? result.message : null;
      throw new Error(typeof message === 'string' ? message : 'Document upload failed. Please try again.');
    }
    if (!result || typeof result !== 'object' || !('id' in result) || typeof result.id !== 'string' || !result.id ||
        !('name' in result) || typeof result.name !== 'string' || !result.name ||
        !('storagePath' in result) || typeof result.storagePath !== 'string' || !result.storagePath) {
      throw new Error('The upload returned incomplete document details.');
    }
    return { id: result.id, name: result.name, storagePath: result.storagePath, downloadUrl: null };
  },
  async listDocuments(opportunityId) {
    const token = readDocumentToken();
    const response = await fetch(`${OPPORTUNITY_SERVICE_URL}/documents?opportunityId=${encodeURIComponent(opportunityId)}`, { headers: { Authorization: `Bearer ${token}` } });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(documentError(result, 'Unable to load opportunity documents.'));
    if (!Array.isArray(result)) throw new Error('The document list returned an invalid response.');
    return result as SourceDocument[];
  },
  async uploadAttachment(opportunityId, file, documentTitle = file.name) {
    const document = await productionOpportunityService.upload({ opportunityId, expectedRevision: 1, idempotencyKey: randomUUID() }, file, true);
    const token = readDocumentToken();
    const response = await fetch(`${OPPORTUNITY_SERVICE_URL}/documents/attach?opportunityId=${encodeURIComponent(opportunityId)}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ storagePath: document.storagePath, documentTitle }),
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(documentError(result, 'Unable to attach the uploaded document.'));
    return document;
  },
  async deleteDocument(opportunityId, document) {
    const token = readDocumentToken();
    const response = await fetch(`${OPPORTUNITY_SERVICE_URL}/documents/attachments/${encodeURIComponent(document.id)}?opportunityId=${encodeURIComponent(opportunityId)}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(documentError(result, 'Unable to delete the document.'));
    }
  },
  async download(opportunityId, document) {
    const filename = document.storagePath?.split('/').pop();
    if (!filename) throw new Error('This document has no stored file to download.');
    let token: unknown;
    try { token = JSON.parse(localStorage.getItem('authState') ?? '{}')?.session?.token; }
    catch { throw new Error('Please sign in again.'); }
    if (typeof token !== 'string' || !token) throw new Error('Please sign in before downloading.');
    const query = opportunityId ? `?opportunityId=${encodeURIComponent(opportunityId)}` : '';
    const response = await fetch(`${OPPORTUNITY_SERVICE_URL}/documents/download/${encodeURIComponent(filename)}${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(typeof result?.message === 'string' ? result.message : 'Document download failed. Please try again.');
    }
    return response.blob();
  },
  async opportunityReport(opportunity, estimationVersion) {
    const token = readDocumentToken();
    // The page's own data is sent, so the server formats exactly what this user can see.
    const response = await fetch(`${OPPORTUNITY_SERVICE_URL}/reports/opportunity-word?opportunityId=${encodeURIComponent(opportunity.id)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ opportunity, estimationVersion }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(documentError(result, 'The Word document could not be created. Please try again.'));
    }
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    const fileName = encoded ? decodeURIComponent(encoded) : /filename="([^"]+)"/i.exec(disposition)?.[1] ?? null;
    return { blob: await response.blob(), fileName };
  },
  extract: () => unavailable('Question extraction'),
  extractionStatus: () => unavailable('Extraction status'),
  async estimationVersion(opportunityId, estimationId) {
    const { data } = await getApolloClient().query<{ estimationVersion: EstimationVersion }>({ query: GET_ESTIMATION_VERSION, variables: { opportunityId: Number(opportunityId), estimationId }, fetchPolicy: 'network-only', errorPolicy: 'none' });
    if (!data.estimationVersion) throw new Error('The saved estimation is unavailable. Refresh and retry.');
    return data.estimationVersion;
  },
  async estimationVersions(opportunityId) {
    const { data } = await getApolloClient().query<{ estimationVersions: EstimationVersion[] }>({ query: GET_ESTIMATION_VERSIONS, variables: { opportunityId: Number(opportunityId) }, fetchPolicy: 'network-only', errorPolicy: 'none' });
    return data.estimationVersions;
  },
  async saveEstimationVersion(command) {
    const { revision, rows, assumptions, grid, rates } = command.estimation;
    const { data } = await getApolloClient().mutate<{ saveEstimationVersion: EstimationVersion }>({ mutation: SAVE_ESTIMATION_VERSION, variables: { opportunityId: Number(command.opportunityId), estimation: { revision, rows: rows.map(({ id, workItem, hours, people, hourlyRate }) => ({ id, workItem, hours, people, hourlyRate })), assumptions, grid, rates }, name: command.name, requestKey: command.idempotencyKey, sourceVersionId: command.sourceVersionId, sourceRevision: command.sourceRevision }, errorPolicy: 'none' });
    if (!data?.saveEstimationVersion) throw new Error('The estimation version was not saved. Please retry.');
    return { version: data.saveEstimationVersion, opportunity: await productionOpportunityService.detail(command.opportunityId) };
  },
  async updateEstimationRates(command) {
    const { data } = await getApolloClient().mutate<{ updateEstimationRates: EstimationVersion }>({ mutation: UPDATE_ESTIMATION_RATES, variables: { ...command, opportunityId: Number(command.opportunityId) }, errorPolicy: 'none' });
    if (!data?.updateEstimationRates) throw new Error('The opportunity rates were not updated. Please retry.');
    return { version: data.updateEstimationRates, opportunity: await productionOpportunityService.detail(command.opportunityId) };
  },
  async saveEstimation(command) {
    const estimation = { revision: command.estimation.revision, assumptions: command.estimation.assumptions, rates: command.estimation.rates,
      ...(command.estimation.grid ? { grid: command.estimation.grid } : {}),
      rows: command.estimation.rows.map(({ id, workItem, hours, people, hourlyRate }) => ({ id, workItem, hours, people, hourlyRate })) };
    const { data } = await getApolloClient().mutate<{ saveOpportunityEstimation: { opportunityId: number } | null }>({
      mutation: SAVE_OPPORTUNITY_ESTIMATION, variables: { opportunityId: Number(command.opportunityId), estimation }, errorPolicy: 'none',
    });
    if (!data?.saveOpportunityEstimation?.opportunityId) throw new Error('No saved estimation was returned. Refresh before retrying.');
    return productionOpportunityService.detail(String(data.saveOpportunityEstimation.opportunityId));
  },
  async saveScope(command) {
    const { revision, summary, risks, alignment } = command.scope;
    const scope = { revision, summary, risks: risks.map(({ id, description, severity }) => ({ id, description, severity })), alignment: alignment.map(({ id, text }) => ({ id, text })) };
    const { data } = await getApolloClient().mutate<{ saveOpportunityScope: { opportunityId: number } | null }>({
      mutation: SAVE_OPPORTUNITY_SCOPE, variables: { opportunityId: Number(command.opportunityId), scope, section: command.section ?? 'ALL' }, errorPolicy: 'none',
    });
    if (!data?.saveOpportunityScope?.opportunityId) throw new Error('The assessment was not saved. Refresh before retrying.');
    return productionOpportunityService.detail(String(data.saveOpportunityScope.opportunityId));
  },
  assign: () => unavailable('Response assignment'),
  async answer(command) {
    if (command.submit) throw new Error('Save the answer directly in RFP Q&A. Answer review is not available.');
    const { data } = await getApolloClient().mutate<{ saveOpportunityAnswer: { opportunityId: number } | null }>({
      mutation: SAVE_OPPORTUNITY_ANSWER,
      variables: { opportunityId: Number(command.opportunityId), responseId: Number(command.responseId), revision: command.responseRevision, answer: command.answer },
      errorPolicy: 'none',
    });
    if (!data?.saveOpportunityAnswer?.opportunityId) throw new Error('No saved answer was returned. Refresh before retrying.');
    return productionOpportunityService.detail(String(data.saveOpportunityAnswer.opportunityId));
  },
  reviewAnswer: () => unavailable('Answer review'),
  holdReasons: () => loadWorkflowReasons(false),
  negotiationReasons: () => loadWorkflowReasons(true),
  async decide(command) {
    if (command.decision === 'RESUBMIT') throw new Error('Use Update Opportunity to save corrections and send the opportunity for review.');
    const workflowActions = {
      SALES_APPROVE: 'APPROVE', SALES_REQUEST_CHANGES: 'REQUEST_CHANGES', SALES_HOLD: 'HOLD',
      SALES_REJECT: 'REJECT', GATE1_NO_GO: 'REJECT', ESTIMATE_REJECT: 'REJECT',
      ESTIMATE_APPROVE: 'APPROVE', ESTIMATE_REQUEST_CHANGES: 'REQUEST_CHANGES', ESTIMATE_HOLD: 'HOLD', SUBMIT_ESTIMATE: 'SUBMIT_ESTIMATE',
      ESTIMATE_REVISION_APPROVE: 'APPROVE_ESTIMATE_REVISION', ESTIMATE_REVISION_DECLINE: 'DECLINE_ESTIMATE_REVISION',
      BID_SUBMITTED: 'BID_SUBMITTED', START_NEGOTIATION: 'START_NEGOTIATION', MARK_WON: 'MARK_WON', MARK_LOST: 'MARK_LOST',
      OPPORTUNITY_HOLD: 'OPPORTUNITY_HOLD', RESUME_NEGOTIATION: 'RESUME_NEGOTIATION', RESUME_PROPOSAL: 'RESUME_PROPOSAL', CLOSE_OPPORTUNITY: 'CLOSE_OPPORTUNITY',
      GATE1_GO: 'APPROVE', GATE1_REQUEST_CHANGES: 'REQUEST_CHANGES', GATE1_HOLD: 'HOLD',
    } as const;
    if (!(command.decision in workflowActions)) return unavailable('This approval decision');
    const action = workflowActions[command.decision as keyof typeof workflowActions];
    const client = getApolloClient();
    if (command.expectedStageId !== undefined || command.expectedSubStageId !== undefined) {
      const { data } = await client.query<{ opportunity: BackendOpportunity | null }>({
        query: GET_OPPORTUNITY, variables: { opportunityId: Number(command.opportunityId) }, fetchPolicy: 'network-only', errorPolicy: 'none',
      });
      if (!data.opportunity) throw new Error('Opportunity not found.');
      if ((command.expectedStageId !== undefined && data.opportunity.stageId !== command.expectedStageId) ||
          (command.expectedSubStageId !== undefined && data.opportunity.subStageId !== command.expectedSubStageId)) {
        throw new Error('This opportunity changed while you were reviewing it. Refresh before making a decision.');
      }
    }
    const { data } = await client.mutate<{ transitionOpportunity: { opportunityId: number } | null }>({
      mutation: TRANSITION_OPPORTUNITY,
      variables: { opportunityId: Number(command.opportunityId), action, comment: command.reason.trim() || null,
        ...(action === 'SUBMIT_ESTIMATE' ? { estimationVersionId: command.estimationVersionId } : {}),
        ...(action === 'SUBMIT_ESTIMATE' && command.estimation ? { estimation: { revision: command.estimation.revision, rows: command.estimation.rows.map(({ id, workItem, hours, people, hourlyRate }) => ({ id, workItem, hours, people, hourlyRate })), assumptions: command.estimation.assumptions, rates: command.estimation.rates, grid: command.estimation.grid } } : {}),
        ...(['HOLD', 'REJECT', 'OPPORTUNITY_HOLD', 'START_NEGOTIATION'].includes(action) ? { reasonCodeId: command.reasonCodeId ?? null } : {}),
        ...(action === 'START_NEGOTIATION' ? { requiresRevisedEstimation: command.requiresRevisedEstimation ?? false } : {}),
      },
      errorPolicy: 'none',
    });
    if (!data?.transitionOpportunity?.opportunityId) throw new Error('No saved decision was returned. Refresh before retrying.');
    notifyPendingWorkChanged();
    return productionOpportunityService.detail(String(data.transitionOpportunity.opportunityId));
  },
  async lookups() {
    const { data } = await getApolloClient().query<{
      currencies: { currencyId: number; currencyName: string; currencyCode: string; currencySymbol: string; isActive: boolean }[];
      industries: { industryId: number; industryName: string; isActive: boolean }[];
      accountTypes: { accountTypeId: number; accountName: string; isActive: boolean }[];
    }>({ query: GET_OPPORTUNITY_LOOKUPS, fetchPolicy: 'network-only' });
    return {
      currencies: data.currencies.filter(x => x.isActive).map(x => ({ id: String(x.currencyId), label: `${x.currencySymbol} · ${x.currencyName}`, code: x.currencyCode })),
      industries: data.industries.filter(x => x.isActive).map(x => ({ id: String(x.industryId), label: x.industryName })),
      accountTypes: data.accountTypes.filter(x => x.isActive).map(x => ({ id: String(x.accountTypeId), label: x.accountName })),
    };
  },
};

function readDocumentToken(): string {
  let token: unknown;
  try { token = JSON.parse(localStorage.getItem('authState') ?? '{}')?.session?.token; }
  catch { throw new Error('Please sign in again.'); }
  if (typeof token !== 'string' || !token) throw new Error('Please sign in before managing documents.');
  return token;
}
function documentError(result: unknown, fallback: string) {
  return result && typeof result === 'object' && 'message' in result && typeof result.message === 'string' ? result.message : fallback;
}

export const OpportunityServiceContext = createContext<OpportunityService>(productionOpportunityService);
export function useOpportunityService() { return useContext(OpportunityServiceContext); }
