import { ESTIMATION_CURRENCY_CODE, applyEstimationRates, estimationPayload } from '../lib/estimationPersistence';
import * as repository from "../repositories/opportunity.repository";
import * as scopeRepository from '../repositories/scope.repository';
import * as validator from "../validators/opportunity.validator";
import * as userService from "../integrations/userService";
import { roleAccess, holdReasonCode } from '../integrations/adminService';
import { opportunityAccess, type OpportunityAccess } from '../lib/opportunityAccess';
import { assertEstimationWritable, estimationWritable, assertEstimationRatesWritable, estimationRatesWritable, assertPreparationWritable, preparationModulesLocked } from '../lib/opportunityPreparation';
import { documentUploadAudit } from '../lib/documentStorage';
import { SCOPE_MAX_BYTES, sanitizeAnswerHtml, sanitizeScopeHtml } from '../lib/richText';
import { transaction } from "../config/db";
import { attachSource } from "../extraction/repository";
import { uuidPattern } from "../extraction/types";
import { sendOpportunityCreatedEmail, sendOpportunityStatusChangedEmail } from "../integrations/mailer";

import {
  notFound,
  conflict,
  validationFailed
} from "../../../../shared/errors/graphqlErrors";

import type {
  OpportunityInput
} from "../repositories/opportunity.repository";

// Best-effort: a saved opportunity's question text already stands on its own
// (it was copied into proposalQuestionSelections). Linking the uploaded source
// document is a bonus (download/re-extraction later), never load-bearing for save.
async function attachSourceDocument(opportunityId: number, userId: number, sourceDocumentId: string | null) {
  // Older records carry a file name rather than an uploaded document's id; there's nothing to link.
  if (sourceDocumentId !== null && !uuidPattern.test(sourceDocumentId)) return;
  try {
    await transaction(client => attachSource(client, opportunityId, userId, sourceDocumentId));
  } catch (error) {
    console.error("Could not link the source document to the opportunity", error);
  }
}

const userName = (user: { firstName?: string | null; lastName?: string | null; email?: string } | null) =>
  user ? [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email || 'Unknown' : 'Unknown';
const rfpTypeLabel = (opportunityTypeId: number | null) => opportunityTypeId === 1 ? 'Questionnaire-based' : 'Generic RFP';

// Best-effort: the opportunity is already saved by the time this runs, so a
// notification failure (bad SMTP config, provider down) never undoes the save.
async function notifyOpportunityCreated(opportunityId: number, userId: number) {
  try {
    const [opportunity, creator, salesHeadRoleId] = await Promise.all([
      repository.findById(opportunityId),
      userService.findUser(userId),
      repository.findSalesHeadRoleId(),
    ]);
    if (!opportunity) return;
    const [owner, salesHeads, stageName, subStageName, currencyCode] = await Promise.all([
      opportunity.ownerId ? userService.findUser(opportunity.ownerId) : Promise.resolve(null),
      salesHeadRoleId ? userService.findActiveUsersByRole(salesHeadRoleId) : Promise.resolve([]),
      repository.findStageName(opportunity.stageId),
      repository.findSubStageName(opportunity.subStageId),
      repository.findCurrencyCode(opportunity.currencyId),
    ]);
    // Notifies Sales Head only — not the owner, since the owner is often the
    // person who just created the opportunity and already knows about it.
    const candidates = salesHeads.map(user => ({ email: user.email, name: userName(user) }))
      .filter((recipient): recipient is { email: string; name: string } => !!recipient.email);
    const seen = new Set<string>();
    const recipients = candidates.filter(recipient => !seen.has(recipient.email) && seen.add(recipient.email));
    await sendOpportunityCreatedEmail(recipients, {
      opportunityNumber: opportunity.opportunityNumber ?? 'Not assigned',
      opportunityName: opportunity.opportunityName ?? 'Untitled',
      accountName: opportunity.clientName ?? null,
      rfpType: rfpTypeLabel(opportunity.opportunityTypeId),
      ownerName: userName(owner),
      estimatedValue: opportunity.estimatedValue,
      currency: currencyCode,
      stageName,
      subStageName,
      expectedCloseDate: opportunity.expectedCloseDate,
      createdByName: userName(creator),
      createdAt: opportunity.createdDt,
    });
  } catch (error) {
    console.error("Could not send the opportunity-created notification email", error);
  }
}

// Workflow roles gated by stage, matching the exact gating projectAllowedActions uses
// (review=Sales Head, gateReview=CEO, estimate=Estimation Team) so "who can act now"
// and "who should be notified" never drift apart.
type WorkflowRole = 'SALES_HEAD' | 'CEO' | 'ESTIMATION';
const ROLE_NAMES: Record<WorkflowRole, string> = { SALES_HEAD: 'Sales Head', CEO: 'Approver', ESTIMATION: 'Estimation Team' };
function actorRoleForStage(stageId: number | null): WorkflowRole | null {
  if (stageId === 1 || stageId === 5 || stageId === 6 || stageId === 10) return 'SALES_HEAD';
  if (stageId === 2 || stageId === 4) return 'CEO';
  if (stageId === 3) return 'ESTIMATION';
  return null;
}
// When an action doesn't hand the opportunity to a new role (hold, reject, request
// changes, or a closing outcome), notify whoever handed it to the current stage instead
// of re-notifying the role that just acted.
function downstreamOfStage(stageId: number | null): 'CREATOR' | WorkflowRole {
  if (stageId === 2) return 'SALES_HEAD';
  if (stageId === 4) return 'ESTIMATION';
  return 'CREATOR';
}

type WorkflowStep = { stageId: number | null; subStageId: number | null };
export type WorkflowEmailAudience = WorkflowRole | 'CREATOR' | 'OWNER';

/**
 * Who is emailed when an opportunity moves from `from` to `to`.
 * The primary recipient is unchanged: the role that must act next, or — when no new role takes
 * over — whoever handed the opportunity to the current stage. On top of that, people who need to
 * know about the decision are copied (e.g. the Approver on bids and outcomes, the creator and owner
 * on rejections and Won/Lost), so no action ends with only the person who clicked being told.
 */
export function workflowEmailAudience(from: WorkflowStep, to: WorkflowStep, notifyCurrentReviewer = false): WorkflowEmailAudience[] {
  const audience = new Set<WorkflowEmailAudience>();
  const oldRole = actorRoleForStage(from.stageId);
  const newRole = actorRoleForStage(to.stageId);
  const advancing = newRole !== null && (newRole !== oldRole || notifyCurrentReviewer);
  audience.add(advancing ? newRole : downstreamOfStage(from.stageId));
  // Corrections returned for review only go to the reviewer.
  if (notifyCurrentReviewer) return [...audience];
  const stakeholders = () => { audience.add('CREATOR'); audience.add('OWNER'); };
  const salesPhase = (stageId: number | null) => stageId === 5 || stageId === 6 || stageId === 10;
  // Final outcomes — Won, Lost, No-Bid / Declined (rejected or closed).
  if (to.stageId === 7 || to.stageId === 8 || to.stageId === 9) { stakeholders(); audience.add('CEO'); audience.add('SALES_HEAD'); }
  // Bid submitted, under negotiation and resumed bids keep the Approver informed.
  if (salesPhase(from.stageId) && salesPhase(to.stageId)) { stakeholders(); audience.add('CEO'); }
  // Sales Head's own review (request changes / hold) also informs the owner.
  if (from.stageId === 1 && to.stageId === 1) stakeholders();
  // Approver's Go decision: the Sales Head learns the opportunity moved to estimation.
  if (from.stageId === 2 && to.stageId === 3) audience.add('SALES_HEAD');
  // Estimate approved: the Estimation Team learns their estimate was accepted.
  if (from.stageId === 4 && to.stageId === 5) audience.add('ESTIMATION');
  // Estimate put on hold: the Sales Head is waiting on it too.
  if (from.stageId === 4 && to.stageId === 4 && to.subStageId === 9) audience.add('SALES_HEAD');
  // Estimation revision request decided (approved → estimation, declined → negotiation): both sides hear.
  if (from.stageId === 4 && from.subStageId === 5) { audience.add('SALES_HEAD'); audience.add('ESTIMATION'); }
  return [...audience];
}

async function workflowEmailRecipients(audience: WorkflowEmailAudience[], opportunity: { createdBy?: number | null; ownerId?: number | null }) {
  const people = await Promise.all(audience.map(async member => {
    // Creator and owner are informed even when they are the person who acted (e.g. a Sales Head
    // closing an opportunity they created) — a status change is still worth a record for them.
    if (member === 'CREATOR') return opportunity.createdBy ? [await userService.findUser(opportunity.createdBy)] : [];
    if (member === 'OWNER') return opportunity.ownerId ? [await userService.findUser(opportunity.ownerId)] : [];
    const roleId = await repository.findRoleIdByName(ROLE_NAMES[member]);
    return roleId ? userService.findActiveUsersByRole(roleId) : [];
  }));
  const seen = new Set<string>();
  return people.flat()
    .map(user => ({ email: user?.email, name: userName(user ?? null) }))
    .filter((recipient): recipient is { email: string; name: string } => !!recipient.email && !seen.has(recipient.email) && !!seen.add(recipient.email));
}

// Best-effort: the transition is already saved by the time this runs, so a
// notification failure never undoes the decision.
// `notifyCurrentReviewer`: send to the role that acts on the opportunity's
// current stage even when the stage didn't change — used when saved
// corrections return an opportunity to its reviewer (Sales Head / CEO).
async function notifyWorkflowTransition(opportunityId: number, userId: number, previous: WorkflowStep, comment: string | null,
  notifyCurrentReviewer = false) {
  try {
    const [opportunity, actor] = await Promise.all([
      repository.findById(opportunityId),
      userService.findUser(userId),
    ]);
    if (!opportunity) return;
    const audience = workflowEmailAudience(previous, { stageId: opportunity.stageId, subStageId: opportunity.subStageId }, notifyCurrentReviewer);
    const recipients = await workflowEmailRecipients(audience, opportunity);
    if (!recipients.length) return;

    const [stageName, subStageName, currencyCode] = await Promise.all([
      repository.findStageName(opportunity.stageId),
      repository.findSubStageName(opportunity.subStageId),
      repository.findCurrencyCode(opportunity.currencyId),
    ]);
    await sendOpportunityStatusChangedEmail(recipients, {
      opportunityNumber: opportunity.opportunityNumber ?? 'Not assigned',
      opportunityName: opportunity.opportunityName ?? 'Untitled',
      accountName: opportunity.clientName ?? null,
      stageName, subStageName,
      estimatedValue: opportunity.estimatedValue,
      currency: currencyCode,
      comment: comment?.trim() || null,
      changedByName: userName(actor),
      changedAt: opportunity.updatedDt ?? new Date().toISOString(),
    });
  } catch (error) {
    console.error("Could not send the opportunity status-change notification email", error);
  }
}

type AuditedAccess = OpportunityAccess & { actorRoleId?: number; actorRoleName?: string | null };

async function accessFor(ctx: any): Promise<AuditedAccess> {
  if (ctx?.opportunityAccess) return ctx.opportunityAccess;
  const pending = loadAccess(ctx);
  if (ctx) ctx.opportunityAccess = pending;
  return pending;
}

async function loadAccess(ctx: any): Promise<AuditedAccess> {
  const userId = ctx?.user?.id;
  if (!Number.isInteger(userId) || userId <= 0) throw conflict('A signed-in user is required.');
  const user = await userService.findUser(userId);
  if (user?.isActive !== true || !user.roleId) throw conflict('An active user with assigned permissions is required.');
  const access = await roleAccess(user.roleId);
  const role = access.role?.id === user.roleId ? access.role : null;
  if (!role?.isActive) throw conflict('An active assigned role is required.');
  return { ...opportunityAccess(userId, access.menus, access.roleAccess, role), actorRoleId: user.roleId, actorRoleName: role?.roleName ?? null };
}

function validateQuestionnaireTypes(selections?: { questionnaireTypeId?: number | null }[]) {
  if (selections?.some(selection => selection.questionnaireTypeId != null && ![1, 2].includes(selection.questionnaireTypeId))) {
    throw validationFailed('Select Document-Based Questionnaire or Client-Predefined Questionnaire.');
  }
}

function validateProposalQuestions(input: OpportunityInput) {
  if (input.proposalQuestionSelections === undefined) return;
  if (!Array.isArray(input.proposalQuestionSelections) || input.proposalQuestionSelections.some(selection =>
    !selection.question?.trim() ||
    (selection.questionId !== null && (!Number.isInteger(selection.questionId) || selection.questionId <= 0)))) {
    throw validationFailed("Questions must contain text and valid master question IDs.");
  }
  validateQuestionnaireTypes(input.proposalQuestionSelections);
}

function projectAllowedActions(opportunity: repository.Opportunity, access: OpportunityAccess): string[] {
  const actions = access.canEdit(opportunity) ? ['EDIT'] : [];
  if (opportunity.stageId === 1 && [1, 3].includes(opportunity.subStageId ?? 0) && access.review) {
    actions.push('SALES_APPROVE');
    actions.push('SALES_REQUEST_CHANGES');
    if (opportunity.subStageId !== 3) actions.push('SALES_HOLD');
    actions.push('SALES_REJECT');
  }
  if (opportunity.stageId === 2 && [4, 5, 6].includes(opportunity.subStageId ?? 0) && access.gateReview) {
    actions.push('GATE1_GO');
    if (opportunity.subStageId !== 5) actions.push('GATE1_REQUEST_CHANGES');
    if (opportunity.subStageId !== 6) actions.push('GATE1_HOLD');
    actions.push('GATE1_NO_GO');
  }
  if (estimationWritable(opportunity) && access.estimate && access.canView(opportunity)) actions.push('EDIT_ESTIMATION');
  if (access.estimate && access.canView(opportunity)) actions.push('VIEW_ALL_ESTIMATIONS');
  if ((opportunity.stageId ?? 0) >= 3 && access.gateReview && access.canView(opportunity)) actions.push('VIEW_ESTIMATION_RATES');
  if (estimationRatesWritable(opportunity) && access.gateReview && access.canView(opportunity)) actions.push('EDIT_ESTIMATION_RATES');
  if (opportunity.stageId === 3 && opportunity.subStageId === 7 && access.estimate) actions.push('SUBMIT_ESTIMATE');
  if (!preparationModulesLocked(opportunity) && access.estimate && access.canView(opportunity)) actions.push('EDIT_SCOPE');
  if (opportunity.stageId === 4 && [8, 9].includes(opportunity.subStageId ?? 0) && access.gateReview) {
    actions.push('ESTIMATE_APPROVE');
    actions.push('ESTIMATE_REQUEST_CHANGES');
    if (opportunity.subStageId === 8) actions.push('ESTIMATE_HOLD');
  }
  if (opportunity.stageId === 4 && opportunity.subStageId === 5 && access.gateReview) {
    actions.push('ESTIMATE_REVISION_APPROVE', 'ESTIMATE_REVISION_DECLINE');
  }
  if (access.review) {
    if (opportunity.stageId === 5 && opportunity.subStageId === 10) actions.push('BID_SUBMITTED');
    if (opportunity.stageId === 5 && opportunity.subStageId === 11) actions.push('START_NEGOTIATION', 'MARK_WON', 'MARK_LOST');
    if (opportunity.stageId === 6 && opportunity.subStageId === 12) actions.push('MARK_WON', 'MARK_LOST');
    if (opportunity.stageId === 10 && opportunity.subStageId === 19) actions.push('RESUME_NEGOTIATION');
    if (opportunity.stageId === 10 && opportunity.subStageId === 20) actions.push('RESUME_PROPOSAL');
    if ([1, 2, 3, 4, 5, 6].includes(opportunity.stageId ?? 0)) actions.push('CLOSE_OPPORTUNITY');
  }
  return actions;
}

async function list(ctx: any, queue = 'PIPELINE') {
  const access = await accessFor(ctx);
  if (!access.canListQueue(queue)) throw conflict('You do not have permission to view this workflow.');
  return (await repository.findAll()).filter(record => access.canViewInQueue(record, queue)).map(record => ({ ...record, allowedActions: projectAllowedActions(record, access) }));
}

async function get(opportunityId: number, ctx: any) {
  const access = await accessFor(ctx);
  const opportunity = await repository.findById(opportunityId);
  if (!opportunity) throw notFound('Opportunity not found.');
  if (!access.canView(opportunity)) throw conflict('You do not have permission to view this opportunity.');
  return { ...opportunity, allowedActions: projectAllowedActions(opportunity, access) };
}

async function create(
  input: OpportunityInput,
  ctx: any
) {
  validateProposalQuestions(input);
  validator.validateCreateOpportunity(input);

  const access = await accessFor(ctx), userId = access.userId;
  if (!access.create) throw conflict('You do not have permission to create opportunities.');
  await validateActiveOwner(input.ownerId);
  const created = await repository.create({
    ...input,
    ...documentUploadAudit(input.filePath, userId),
    stageId: 1,
    subStageId: 1,
    assignedTo: null,
  }, userId);
  const sourceDocumentId = (input as OpportunityInput & { sourceDocumentId?: string | null }).sourceDocumentId;
  if (sourceDocumentId) await attachSourceDocument(created.opportunityId, userId, sourceDocumentId);
  void notifyOpportunityCreated(created.opportunityId, userId);
  return created;
}

async function createRfpIntakeOpportunity(input: repository.RfpIntakeOpportunityInput, ctx: any) {
  validateQuestionnaireTypes(input.questionSelections);
  if (![1, 2].includes(input.rfpType)) {
    throw validationFailed("Select Questionnaire or Generic RFP.");
  }
  if (!input.opportunityName?.trim()) {
    throw validationFailed("Opportunity Name is required.");
  }

  if (!Array.isArray(input.questions) || input.questions.length === 0) {
    throw validationFailed("Select at least one proposal section.");
  }

  if (input.questions.some((question) => !question?.trim())) {
    throw validationFailed("The selected proposal sections are invalid.");
  }
  if (input.questionSelections?.some((selection) =>
    !Number.isInteger(selection.questionId) || selection.questionId <= 0 || !selection.question?.trim()
  )) {
    throw validationFailed("The selected proposal section IDs are invalid.");
  }
  if (!input.client?.clientName?.trim() || !Number.isInteger(input.client.accountTypeId) || Number(input.client.accountTypeId) <= 0 ||
      !Number.isInteger(input.client.industryId) || Number(input.client.industryId) <= 0 ||
      !input.client.city?.trim() || !input.client.state?.trim() || !input.client.country?.trim()) {
    throw validationFailed("Complete the client details before saving the opportunity.");
  }
  if ((input.client.streetAddress?.length ?? 0) > 500) {
    throw validationFailed("Client street address must be 500 characters or fewer.");
  }
  if (!Array.isArray(input.contacts) || input.contacts.length === 0 || input.contacts.some((contact) =>
    !contact.fullName?.trim() || !contact.titleRole?.trim() || !contact.email?.trim() ||
    !contact.phone?.trim() || !Number.isInteger(contact.roleInDecision) || contact.roleInDecision <= 0
  )) {
    throw validationFailed("Complete at least one valid client contact before saving the opportunity.");
  }
  if (!Number.isInteger(input.ownerId) || input.ownerId <= 0) {
    throw validationFailed("A valid opportunity owner is required.");
  }
  if (!Number.isInteger(input.currencyId) || input.currencyId <= 0) {
    throw validationFailed("A valid currency is required.");
  }
  if (!Number.isFinite(input.estimatedValue) || input.estimatedValue <= 0 ||
      Math.round(input.estimatedValue * 100) / 100 <= 0) {
    throw validationFailed("Client budget must be greater than zero.");
  }
  if (!Number.isInteger(input.sourceTypeId) || input.sourceTypeId <= 0 ||
      !Number.isInteger(input.rfpType) || input.rfpType <= 0) {
    throw validationFailed("A valid opportunity source and RFP type are required.");
  }

  const access = await accessFor(ctx), userId = access.userId;
  if (!access.create) throw conflict('You do not have permission to create opportunities.');
  await validateActiveOwner(input.ownerId);
  const created = await repository.finalizeRfpIntakeOpportunity(input, userId, null);
  void notifyOpportunityCreated(created.opportunityId, userId);
  return created;
}

async function updateRfpIntakeOpportunity(
  opportunityId: number,
  input: repository.RfpIntakeOpportunityUpdateInput,
  ctx: any
) {
  validateQuestionnaireTypes(input.questionSelections);
  if (![1, 2].includes(input.rfpType)) {
    throw validationFailed("Select Questionnaire or Generic RFP.");
  }
  if (!input.opportunityName?.trim() || !input.client?.clientName?.trim() ||
      !Number.isInteger(input.client.accountTypeId) || Number(input.client.accountTypeId) <= 0 ||
      !Number.isInteger(input.client.industryId) || Number(input.client.industryId) <= 0 ||
      !input.client.city?.trim() || !input.client.state?.trim() || !input.client.country?.trim()) {
    throw validationFailed("Complete the opportunity and client details before saving.");
  }
  if ((input.client.streetAddress?.length ?? 0) > 500) {
    throw validationFailed("Client street address must be 500 characters or fewer.");
  }
  if (!Array.isArray(input.contacts) || input.contacts.length === 0 || input.contacts.some((contact) =>
    !contact.fullName?.trim() || !contact.titleRole?.trim() || !contact.email?.trim() ||
    !contact.phone?.trim() || !Number.isInteger(contact.roleInDecision) || contact.roleInDecision <= 0
  )) {
    throw validationFailed("Complete at least one valid client contact before saving the opportunity.");
  }
  if (!Array.isArray(input.questions) || input.questions.length === 0 || input.questions.some((question) => !question?.trim())) {
    throw validationFailed("Select at least one valid proposal section before saving the opportunity.");
  }
  if (input.questionSelections?.some((selection) =>
    !Number.isInteger(selection.questionId) || selection.questionId <= 0 || !selection.question?.trim()
  )) {
    throw validationFailed("The selected proposal section IDs are invalid.");
  }
  if (!Number.isFinite(input.estimatedValue) || input.estimatedValue <= 0 ||
      Math.round(input.estimatedValue * 100) / 100 <= 0) {
    throw validationFailed("Client budget must be greater than zero.");
  }
  if (!Number.isInteger(input.ownerId) || input.ownerId <= 0 ||
      !Number.isInteger(input.currencyId) || input.currencyId <= 0 ||
      !Number.isInteger(input.sourceTypeId) || input.sourceTypeId <= 0 ||
      !Number.isInteger(input.rfpType) || input.rfpType <= 0) {
    throw validationFailed("Complete the required opportunity fields before saving.");
  }

  const access = await accessFor(ctx), userId = access.userId;
  const current = await repository.findById(opportunityId);
  if (!current) throw notFound("Opportunity not found.");
  assertCanEdit(current, access);
  if (input.ownerId !== current.ownerId) throw conflict("The opportunity owner cannot be changed during review.");

  const updated = await repository.updateRfpIntakeOpportunity(opportunityId, input, userId, workflowAudit(access), access.review);
  if (!updated) throw notFound("Opportunity not found.");
  notifyIfReturnedForReview(opportunityId, userId, current, updated);
  return updated;
}

type WorkflowAction = repository.OpportunityWorkflowAction;

function workflowAudit(access: AuditedAccess): repository.WorkflowAudit {
  return { roleId: access.actorRoleId ?? null, roleName: access.actorRoleName ?? null, reasonCodeId: null };
}

function assertCanEdit(opportunity: repository.Opportunity, access: OpportunityAccess) {
  if (!access.canEdit(opportunity)) throw conflict('You cannot edit this opportunity at its current workflow step.');
}

// Used by question extraction to confirm the caller may attach/upload a source document to
// this opportunity. Same edit policy as every other opportunity edit. Accepts the caller's own
// ctx (if it already resolved access this request) so this doesn't re-fetch role/menu access
// and re-look-up the user from scratch when it was just done a moment ago.
async function assertExtractionEdit(opportunityId: number, userId: number, ctx?: any) {
  const current = await repository.findById(opportunityId);
  if (!current) throw notFound("Opportunity not found.");
  assertCanEdit(current, await accessFor(ctx ?? { user: { id: userId } }));
  assertPreparationWritable(current);
}

async function reviewBySalesHead(
  opportunityId: number,
  opportunity: repository.Opportunity,
  userId: number,
  access: OpportunityAccess,
  action: WorkflowAction,
  comment: string | null,
  audit: repository.WorkflowAudit
) {
  if (!access.review || opportunity.stageId !== 1 ||
      ![1, 2, 3].includes(opportunity.subStageId ?? 0)) {
    throw conflict("The Sales Head role and a pending, changes-requested or held sales review are required.");
  }

  if (opportunity.subStageId === 2) {
    throw conflict('Changes have been requested. Wait for the opportunity creator or Sales Head to update the opportunity before reviewing again.');
  }

  if (action === "REQUEST_CHANGES") {
    if (!comment?.trim()) throw validationFailed("Add the changes requested for the opportunity creator.");
    return persistTransition(opportunity, opportunityId, 1, 2, opportunity.createdBy, userId, comment.trim(), null, audit);
  }
  if (action === "HOLD") {
    return persistTransition(opportunity, opportunityId, 1, 3, null, userId, comment?.trim() || null, null, audit);
  }
  if (action === "APPROVE") {
    return persistTransition(opportunity, opportunityId, 2, 4, null, userId, comment?.trim() || null, null, audit);
  }
  if (action === 'REJECT') return persistTransition(opportunity, opportunityId, 9, 15, null, userId, comment?.trim() || null, null, audit);
  throw validationFailed("Unknown opportunity workflow action.");
}

async function reviewByCeo(
  opportunityId: number,
  opportunity: repository.Opportunity,
  userId: number,
  access: OpportunityAccess,
  action: WorkflowAction,
  comment: string | null,
  audit: repository.WorkflowAudit
) {
  const canReview = opportunity.stageId === 2 && [4, 5, 6].includes(opportunity.subStageId ?? 0);
  if (!access.gateReview || !canReview) {
    throw conflict("The CEO role and a pending, changes-requested or held Go/No-Go review are required.");
  }

  if (action === "REQUEST_CHANGES") {
    if (opportunity.subStageId === 5) throw conflict('Changes have already been requested. Choose another available action.');
    if (!comment?.trim()) throw validationFailed("Add the changes requested for the Sales Head.");
    return persistTransition(opportunity, opportunityId, 2, 5, null, userId, comment.trim(), null, audit);
  }
  if (action === "HOLD") {
    return persistTransition(opportunity, opportunityId, 2, 6, null, userId, comment?.trim() || null, null, audit);
  }
  if (action === "APPROVE") {
    return persistTransition(opportunity, opportunityId, 3, 7, null, userId, comment?.trim() || null, null, audit);
  }
  if (action === 'REJECT') return persistTransition(opportunity, opportunityId, 9, 16, null, userId, comment?.trim() || null, null, audit);
  throw validationFailed("Unknown CEO Go/No-Go action.");
}

function persistTransition(current: repository.Opportunity, opportunityId: number, stageId: number, subStageId: number,
  assignedTo: number | null, userId: number, comment: string | null, description: string | null, audit: repository.WorkflowAudit) {
  return repository.transitionWorkflow(opportunityId, stageId, subStageId, assignedTo, userId, comment, description, audit,
    { stageId: current.stageId, subStageId: current.subStageId });
}

async function transitionWorkflow(
  opportunityId: number,
  action: WorkflowAction,
  comment: string | null,
  opportunityDescription: string | null,
  ctx: any,
  reasonCodeId?: number | null,
  requiresRevisedEstimation = false,
  estimation?: repository.OpportunityEstimation,
  estimationVersionId?: string
) {
  const before = await repository.findById(opportunityId);
  const result = await transitionWorkflowCore(opportunityId, action, comment, opportunityDescription, ctx, reasonCodeId, requiresRevisedEstimation, estimation, estimationVersionId);
  if (result && before) {
    const userId = (await accessFor(ctx)).userId;
    void notifyWorkflowTransition(opportunityId, userId, { stageId: before.stageId, subStageId: before.subStageId }, comment);
  }
  return result;
}

async function transitionWorkflowCore(
  opportunityId: number,
  action: WorkflowAction,
  comment: string | null,
  opportunityDescription: string | null,
  ctx: any,
  reasonCodeId?: number | null,
  requiresRevisedEstimation = false,
  estimation?: repository.OpportunityEstimation,
  estimationVersionId?: string
) {
  const access = await accessFor(ctx), userId = access.userId;
  const opportunity = await repository.findById(opportunityId);
  if (!opportunity) throw notFound('Opportunity not found.');
  const audit = workflowAudit(access);
  if (requiresRevisedEstimation && action !== 'START_NEGOTIATION') throw validationFailed('Estimation revision requests are only available during negotiation.');
  if (action === 'RESUBMIT') throw validationFailed('Use Update Opportunity to save corrections and send the opportunity for review.');
  if (action === 'OPPORTUNITY_HOLD') throw validationFailed('Hold is not available after bid submission. Choose Under Negotiation, Won or Lost.');
  const reviewingSales = opportunity.stageId === 1 && [1, 3].includes(opportunity.subStageId ?? 0) && access.review;
  const reviewingCeo = opportunity.stageId === 2 && [4, 5, 6].includes(opportunity.subStageId ?? 0) && access.gateReview;
  const reviewingEstimate = opportunity.stageId === 4 && [8, 9].includes(opportunity.subStageId ?? 0) && access.gateReview;
  const submittedBid = opportunity.stageId === 5 && opportunity.subStageId === 11;
  if (action === 'REJECT' && reviewingEstimate) {
    throw conflict('Estimation cannot be rejected. Use Request Changes to return it to the Estimation Team.');
  }
  if (action === 'HOLD' && (reviewingSales && opportunity.subStageId === 3 || reviewingCeo && opportunity.subStageId === 6 || reviewingEstimate && opportunity.subStageId === 9)) {
    throw conflict('This opportunity is already on hold. Choose another available action.');
  }
  const closing = action === 'CLOSE_OPPORTUNITY' && access.review && [1, 2, 3, 4, 5, 6].includes(opportunity.stageId ?? 0);
  if (action === 'START_NEGOTIATION') {
    if (!access.review || !submittedBid) throw conflict('The Sales Head role and the preceding sales workflow step are required.');
    if (!Number.isSafeInteger(reasonCodeId) || (reasonCodeId ?? 0) <= 0) throw validationFailed('Select a negotiation reason.');
    const reason = await holdReasonCode(reasonCodeId!);
    if (!reason || !reason.isActive || reason.id !== reasonCodeId || reason.isNegotiationReason !== true) throw validationFailed('Select an active negotiation reason.');
    audit.reasonCodeId = reason.id;
    return persistTransition(opportunity, opportunityId, requiresRevisedEstimation ? 4 : 6, requiresRevisedEstimation ? 5 : 12,
      null, userId, comment?.trim() || null, null, audit);
  }
  if (action === 'APPROVE_ESTIMATE_REVISION' || action === 'DECLINE_ESTIMATE_REVISION') {
    if (!access.gateReview || opportunity.stageId !== 4 || opportunity.subStageId !== 5) {
      throw conflict('The CEO role and a pending estimation revision request are required.');
    }
    const approve = action === 'APPROVE_ESTIMATE_REVISION';
    return persistTransition(opportunity, opportunityId, approve ? 3 : 6, approve ? 7 : 12, null, userId, comment?.trim() || null, null, audit);
  }
  if ((action === 'HOLD' || action === 'REJECT') && (reviewingSales || reviewingCeo || reviewingEstimate)) {
    const reasonLabel = action === 'HOLD' ? 'hold' : 'rejection';
    if (!Number.isSafeInteger(reasonCodeId) || (reasonCodeId ?? 0) <= 0) throw validationFailed(`Select a ${reasonLabel} reason.`);
    const reason = await holdReasonCode(reasonCodeId!);
    if (!reason || !reason.isActive || reason.id !== reasonCodeId || reason.isNegotiationReason === true) throw validationFailed(`Select an active ${reasonLabel} reason.`);
    audit.reasonCodeId = reason.id;
  }

  if (action === 'CLOSE_OPPORTUNITY') {
    if (!closing) throw conflict('Only the Sales Head can close an open opportunity.');
    return persistTransition(opportunity, opportunityId, 9, 18, null, userId, comment?.trim() || null, null, audit);
  }
  const salesTargets = {
    BID_SUBMITTED: [5, 10, 5, 11],
    MARK_WON: [6, 12, 7, 13], MARK_LOST: [6, 12, 8, 14],
    RESUME_NEGOTIATION: [10, 19, 6, 12], RESUME_PROPOSAL: [10, 20, 5, 11],
  } as const;
  if (action in salesTargets) {
    const [fromStage, fromSubstage, toStage, toSubstage] = salesTargets[action as keyof typeof salesTargets];
    const outcomeAfterBid = submittedBid && ['MARK_WON', 'MARK_LOST'].includes(action);
    if (!access.review || !outcomeAfterBid && (opportunity.stageId !== fromStage || opportunity.subStageId !== fromSubstage)) throw conflict('The Sales Head role and the preceding sales workflow step are required.');
    return persistTransition(opportunity, opportunityId, toStage, toSubstage, null, userId, comment?.trim() || null, null, audit);
  }

  if (action === 'SUBMIT_ESTIMATE') {
    if (access.estimate && opportunity.stageId === 4 && [8, 9].includes(opportunity.subStageId ?? 0)) {
      throw conflict('Estimation already submitted.');
    }
    if (!access.estimate || opportunity.stageId !== 3 || opportunity.subStageId !== 7) {
      throw conflict('The Estimation Team role and an in-progress estimate are required.');
    }
    if (!estimationVersionId || !/^[1-9]\d*$/.test(estimationVersionId)) throw validationFailed('Select a saved estimation before submitting to CEO.');
    const version = await repository.findEstimationVersion(opportunityId, estimationVersionId);
    if (!version) throw validationFailed('Select a saved estimation belonging to this opportunity.');
    validateCompletedEstimate(version.estimation);
    if (version.currencyCode !== ESTIMATION_CURRENCY_CODE) throw validationFailed('The selected estimation uses a different currency. Save a new estimation before submitting.');
    const currentEstimate = await repository.findEstimation(opportunityId);
    if (!currentEstimate) throw conflict('The current estimate is unavailable. Refresh before submitting.');
    const note = [comment?.trim(), `Estimation: ${version.name} (V${version.version})`].filter(Boolean).join('\n');
    return repository.transitionWorkflow(opportunityId, 4, 8, null, userId, note, null, audit,
      { stageId: opportunity.stageId, subStageId: opportunity.subStageId, estimationRevision: currentEstimate.revision, selectedVersionId: version.id, selectedRevision: version.revision });
  }
  if (opportunity.stageId === 4 && [8, 9].includes(opportunity.subStageId ?? 0)) {
    if (!access.gateReview) throw conflict('The CEO role is required to review estimates.');
    if (action === 'HOLD') return persistTransition(opportunity, opportunityId, 4, 9, null, userId, comment?.trim() || null, null, audit);
    if (action === 'REQUEST_CHANGES') {
      if (!comment?.trim()) throw validationFailed('Enter the changes requested for the estimation team.');
      return repository.transitionWorkflow(opportunityId, 3, 7, null, userId, comment.trim(), null, audit,
        { stageId: opportunity.stageId, subStageId: opportunity.subStageId },
        { stageId: 4, subStageId: 17, comment: comment.trim() });
    }
    if (action === 'APPROVE') {
      const estimate = await repository.findEstimation(opportunityId);
      validateCompletedEstimate(estimate);
      return repository.transitionWorkflow(opportunityId, 5, 10, null, userId, comment?.trim() || null, null, audit,
        { stageId: opportunity.stageId, subStageId: opportunity.subStageId, estimationRevision: estimate!.revision });
    }
    throw validationFailed('Use Hold, Request Changes or Approve for estimate review.');
  }
  if (opportunity.stageId === 1) {
    return reviewBySalesHead(opportunityId, opportunity, userId, access, action, comment, audit);
  }
  if (opportunity.stageId === 2) {
    return reviewByCeo(opportunityId, opportunity, userId, access, action, comment, audit);
  }
  throw conflict('No workflow action is available at the current step.');
}

async function update(
  opportunityId: number,
  input: OpportunityInput,
  ctx: any
) {
  validateProposalQuestions(input);
  const current = await repository.findById(opportunityId);

  if (!current) {
    throw notFound("Opportunity not found");
  }

  if (input.stageId !== undefined || input.subStageId !== undefined || input.assignedTo !== undefined) {
    throw validationFailed("Use the workflow actions to change opportunity stage or assignment.");
  }

  validator.validateUpdateOpportunity({ ...current, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) });

  const access = await accessFor(ctx), userId = access.userId;
  assertCanEdit(current, access);
  if (input.ownerId !== undefined && input.ownerId !== current.ownerId) {
    throw conflict("The opportunity owner cannot be changed during review.");
  }

  const patch = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined)
  ) as OpportunityInput;

  const updated = await repository.update(
    opportunityId,
    { ...current, ...patch, ...documentUploadAudit(patch.filePath === undefined ? current.filePath : patch.filePath, userId, current) },
    userId,
    workflowAudit(access),
    access.review
  );
  notifyIfReturnedForReview(opportunityId, userId, current, updated);
  const sourceDocumentId = (input as OpportunityInput & { sourceDocumentId?: string | null }).sourceDocumentId;
  if (sourceDocumentId !== undefined) await attachSourceDocument(opportunityId, userId, sourceDocumentId);
  return updated;
}

// Saving corrections on an opportunity sent back for changes returns it to
// its reviewer (Changes Requested → Pending Review) without going through a
// workflow action, so it gets the same status email here.
function notifyIfReturnedForReview(opportunityId: number, userId: number,
  before: { stageId: number | null; subStageId: number | null },
  after: { stageId?: number | null; subStageId?: number | null } | null | undefined) {
  if (!after || (after.stageId === before.stageId && after.subStageId === before.subStageId)) return;
  const reviewer = after.stageId === 2 ? 'CEO' : 'Sales Head';
  void notifyWorkflowTransition(opportunityId, userId, before, `Opportunity updated and sent to ${reviewer} for review.`, true);
}

async function validateActiveOwner(ownerId: number | null | undefined) {
  if (!Number.isInteger(ownerId) || !ownerId || ownerId <= 0) throw validationFailed("Select an active opportunity owner.");
  const owner = await userService.findUser(ownerId);
  if (owner?.isActive !== true) throw validationFailed("The selected opportunity owner must be an active user.");
}

async function listClients(ctx: any) {
  const access = await accessFor(ctx);
  if (!access.readClients) throw conflict('You do not have permission to view clients.');
  return repository.findClients();
}

export async function createClient(input: repository.RfpIntakeClientInput, contacts: repository.RfpIntakeContactInput[], ctx: any) {
  return saveDirectoryClient(null, input, contacts, ctx);
}

export async function updateClient(clientId: number, input: repository.RfpIntakeClientInput, contacts: repository.RfpIntakeContactInput[], ctx: any) {
  if (!Number.isInteger(clientId) || clientId <= 0) throw validationFailed('Select a valid client.');
  return saveDirectoryClient(clientId, input, contacts, ctx);
}

async function saveDirectoryClient(id: number | null, input: repository.RfpIntakeClientInput, contacts: repository.RfpIntakeContactInput[], ctx: any) {
  const access = await accessFor(ctx), userId = access.userId;
  if (!(id === null ? access.create : access.edit)) throw conflict('You do not have permission to create or update clients.');
  const hasAccountType = Number.isInteger(input.accountTypeId) && Number(input.accountTypeId) > 0;
  const hasIndustry = Number.isInteger(input.industryId) && Number(input.industryId) > 0;
  if (!hasAccountType || !hasIndustry) {
    throw validationFailed('Select a valid account type and sector / industry.');
  }
  const fields: [string, string | null | undefined, number, boolean][] = [
    ['Client name', input.clientName, 255, true], ['Website', input.website, 500, false],
    ['City', input.city, 100, true], ['State', input.state, 100, true],
    ['Country', input.country, 100, true], ['Street address', input.streetAddress, 500, false],
  ];
  for (const [label, value, max, required] of fields) {
    if ((required && !value?.trim()) || (value?.trim().length ?? 0) > max) {
      throw validationFailed(`${label} ${required ? 'is required and ' : ''}must be at most ${max} characters.`);
    }
  }
  if (!Number.isInteger(input.accountTypeId) || Number(input.accountTypeId) <= 0) throw validationFailed('Account type is required.');
  if (!Number.isInteger(input.industryId) || Number(input.industryId) <= 0) throw validationFailed('Sector is required.');
  if (!contacts.length) throw validationFailed("A primary contact is required.");
  const emails = new Set<string>();
  for (const contact of contacts) {
    if (!contact.fullName?.trim() || contact.fullName.trim().length > 255 ||
      !contact.titleRole?.trim() || contact.titleRole.trim().length > 150 ||
      !contact.email?.trim() || contact.email.trim().length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email.trim()) ||
      !contact.phone?.trim() || contact.phone.trim().length > 20 || !Number.isInteger(contact.roleInDecision) || contact.roleInDecision <= 0) {
      throw validationFailed("Complete each contact with a valid name, title, email, phone and decision role.");
    }
    if (contact.roleInDecision > 10 || (contact.roleInDecision === 10 && !contact.roleInDecisionOther?.trim()) || (contact.roleInDecisionOther?.trim().length ?? 0) > 255) {
      throw validationFailed('Select a valid decision role and provide text for Other.');
    }
    const email = contact.email.trim().toLowerCase();
    if (emails.has(email)) throw validationFailed("Contact emails must be unique within the client.");
    emails.add(email);
  }
  const clientId = id === null ? await repository.createClient(input, contacts, userId) : await repository.updateClient(id, input, contacts, userId);
  return (await repository.findClients()).find(client => client.clientId === clientId);
}

export async function canCreateClient(ctx: any) {
  if (!Number.isInteger(ctx?.user?.id) || ctx.user.id <= 0) return false;
  return (await accessFor(ctx)).create;
}

export async function canUpdateClient(ctx: any) {
  if (!Number.isInteger(ctx?.user?.id) || ctx.user.id <= 0) return false;
  return (await accessFor(ctx)).edit;
}

export async function canUploadDocument(ctx: any) {
  const access = await accessFor(ctx);
  return access.create || access.edit;
}

export async function canUploadOpportunityDocument(opportunityId: number, ctx: any) {
  try {
    // `get` enforces the user's access scope for this specific opportunity.
    await get(opportunityId, ctx);
    const access = await accessFor(ctx);
    return access.create || access.edit || access.review || access.gateReview;
  } catch {
    return false;
  }
}

export async function canViewOpportunityDocuments(opportunityId: number, ctx: any) {
  try {
    await get(opportunityId, ctx);
    return true;
  } catch {
    return false;
  }
}

export async function allowedActions(opportunity: repository.Opportunity, ctx: any) {
  return projectAllowedActions(opportunity, await accessFor(ctx));
}

export async function getEstimation(opportunityId: number, ctx: any) {
  await get(opportunityId, ctx);
  if (!(await accessFor(ctx)).estimate) {
    const [submitted] = await repository.listEstimationVersions(opportunityId, true);
    return submitted?.estimation ?? null;
  }
  return repository.findEstimation(opportunityId);
}

export async function getResponses(opportunityId: number, ctx: any) {
  const opportunity = await get(opportunityId, ctx);
  return (await repository.findResponses(opportunityId)).map(response => ({
    ...response, allowedActions: preparationModulesLocked(opportunity) ? [] : ['SAVE_ANSWER'],
  }));
}

export async function getScope(opportunityId: number, ctx: any) {
  await get(opportunityId, ctx);
  return scopeRepository.findScope(opportunityId);
}

export async function saveScope(
  opportunityId: number,
  scope: scopeRepository.OpportunityScope,
  section: scopeRepository.AssessmentSection = 'ALL',
  ctx: any
) {
  const opportunity = await get(opportunityId, ctx);
  const access = await accessFor(ctx);

  assertPreparationWritable(opportunity);
  if (!access.estimate) throw conflict('Only users with Estimation access can edit opportunity scope or assessment.');

  if (
    !scope ||
    !Number.isSafeInteger(scope.revision) ||
    scope.revision < 0 ||
    !['ALL', 'SCOPE', 'RISKS', 'ALIGNMENT'].includes(section)
  ) {
    throw validationFailed(
      'Provide a valid assessment revision and section.'
    );
  }

  const text = (value: unknown) =>
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 100000;

  // Scope is optional and independent of Risks and Alignment.
  // Removed mandatory Scope description validation.
  // The rich-text Scope (formatting, tables and embedded images) is size-limited and
  // cleaned of scripts and unsafe markup before it is stored.
  if (section === 'ALL' || section === 'SCOPE') {
    if (typeof scope.summary !== 'string') throw validationFailed('Provide the scope text.');
    if (Buffer.byteLength(scope.summary, 'utf8') > SCOPE_MAX_BYTES) {
      throw validationFailed('Scope is too large (maximum 5 MB including images). Use smaller images, or attach large files in the Documents tab.');
    }
    scope = { ...scope, summary: sanitizeScopeHtml(scope.summary) };
  }

  const validateItems = (
    items: { id: string }[] | undefined,
    description: (item: any) => unknown
  ) => {
    const ids = new Set<string>();

    if (!Array.isArray(items) || items.length > 500) {
      throw validationFailed(
        'Provide at most 500 assessment items per section.'
      );
    }

    for (const item of items) {
      if (
        !item ||
        typeof item.id !== 'string' ||
        !/^(?:[1-9]\d{0,9}|draft-[a-zA-Z0-9-]{1,100})$/.test(item.id) ||
        ids.has(item.id) ||
        !text(description(item))
      ) {
        throw validationFailed(
          'Each assessment item needs a unique saved or draft ID and a description (maximum 100,000 characters).'
        );
      }

      ids.add(item.id);
    }
  };

  // Risks are independent of Scope and Alignment.
  if (section === 'ALL' || section === 'RISKS') {
    validateItems(scope.risks, item => item.description);

    if (
      scope.risks.some(
        item => !['LOW', 'MEDIUM', 'HIGH'].includes(item.severity)
      )
    ) {
      throw validationFailed(
        'Select Low, Medium or High risk severity.'
      );
    }
  }

  // Alignment is independent of Scope and Risks.
  if (section === 'ALL' || section === 'ALIGNMENT') {
    validateItems(scope.alignment, item => item.text);
  }

  await scopeRepository.saveScope(
    opportunityId,
    scope,
    section,
    access.userId
  );

  return get(opportunityId, ctx);
}

export async function saveAnswer(opportunityId: number, responseId: number, revision: number, answer: string, ctx: any) {
  const access = await accessFor(ctx);
  assertPreparationWritable(await get(opportunityId, ctx));
  if (!Number.isSafeInteger(responseId) || responseId <= 0 || !Number.isSafeInteger(revision) || revision < 0) {
    throw validationFailed('Select a saved opportunity question and its current revision.');
  }
  if (typeof answer !== 'string') throw validationFailed('The answer must be text.');
  if (Buffer.byteLength(answer, 'utf8') > SCOPE_MAX_BYTES) throw validationFailed('The answer is too large (maximum 5 MB including images). Use smaller images or split the content.');
  await repository.saveAnswer(opportunityId, responseId, revision, sanitizeAnswerHtml(answer), access.userId);
  return get(opportunityId, ctx);
}

export async function getStageHistory(opportunityId: number, ctx: any) {
  await get(opportunityId, ctx);
  return repository.findStageHistory(opportunityId);
}

function validateEstimationDraft(input: repository.OpportunityEstimation) {
  if (input.rates !== undefined && (!Array.isArray(input.rates) || input.rates.length > 500 ||
    new Set(input.rates.map(rate => rate.roleCode)).size !== input.rates.length || input.rates.some(rate =>
      !rate || !input.grid?.roleCodes.includes(rate.roleCode) || !/^\d{1,10}(\.\d{1,4})?$/.test(rate.rate) || Number(rate.rate) <= 0 ||
      !['monthly', 'weekly'].includes(rate.rateType.toLowerCase()) || rate.currencyCode !== ESTIMATION_CURRENCY_CODE))) {
    throw validationFailed('Use unique technical roles with positive USD monthly or weekly rates (up to four decimal places).');
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 0 || !Array.isArray(input.rows) || input.rows.length > 500) throw validationFailed('Provide an estimation revision and at most 500 work items.');
  // Drafts may be incomplete. Preserve blanks and zero-effort selections, but
  // reject malformed or negative values rather than silently losing them.
  if (input.grid) {
    const grid = input.grid;
    const validQuantity = (value: unknown) => typeof value === 'string' && (value === '' || /^\d{1,12}(\.\d{1,4})?$/.test(value));
    const validPhase = (value: number) => Number.isSafeInteger(value) && value > 0;
    if (!Array.isArray(grid.phaseIds) || !Array.isArray(grid.roleCodes) || !Array.isArray(grid.durations) || !Array.isArray(grid.allocations) ||
      [grid.phaseIds, grid.roleCodes, grid.durations, grid.allocations].some(values => values.length > 500) ||
      grid.phaseIds.some(id => !validPhase(id)) || new Set(grid.phaseIds).size !== grid.phaseIds.length ||
      grid.roleCodes.some(code => typeof code !== 'string' || !code.trim() || code.length > 100) || new Set(grid.roleCodes).size !== grid.roleCodes.length ||
      grid.durations.some(item => !item || !grid.phaseIds.includes(item.phaseId) || !validQuantity(item.weeks)) ||
      new Set(grid.durations.map(item => item.phaseId)).size !== grid.durations.length ||
      grid.allocations.some(item => !item || !grid.phaseIds.includes(item.phaseId) || !grid.roleCodes.includes(item.roleCode) || !validQuantity(item.effort)) ||
      new Set(grid.allocations.map(item => JSON.stringify([item.phaseId, item.roleCode]))).size !== grid.allocations.length) {
      throw validationFailed('Use unique selected phases and roles, with non-negative duration and allocation values of at most four decimal places (maximum 500 entries).');
    }
  }
  const ids = new Set<string>();
  const decimal = (value: string) => {
    if (typeof value !== 'string' || !/^\d{1,12}(\.\d{1,4})?$/.test(value)) throw validationFailed('Use non-negative hours and rates with at most four decimal places.');
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0'));
  };
  for (const row of input.rows) {
    if (!row.id?.trim() || ids.has(row.id) || !row.workItem?.trim() || !Number.isSafeInteger(row.people) || row.people < 1 || row.people > 100000) throw validationFailed('Each work item needs a unique ID, a name and a positive whole number of people.');
    ids.add(row.id);
    decimal(row.hours); decimal(row.hourlyRate);
  }
  const total = estimationPayload(input).cost.total;
  const cents = BigInt(total.replace('.', ''));
  if (cents > 999999999999999999n) throw validationFailed('The estimation total is too large.');
  return total;
}

function validateCompletedEstimate(estimate: repository.OpportunityEstimation | null | undefined) {
  if (estimate) validateEstimationDraft(estimate);
  const grid = estimate?.grid;
  if (!estimate || !grid || !grid.phaseIds?.length || !grid.roleCodes?.length || !estimate.rows?.length) throw validationFailed('Select at least one phase and technical role and complete the estimate before submitting.');
  for (const phaseId of grid.phaseIds) {
    const duration = grid.durations.find(item => item.phaseId === phaseId)?.weeks;
    if (!duration || !Number.isFinite(Number(duration)) || Number(duration) <= 0) throw validationFailed('Enter a positive duration for every selected phase.');
    for (const roleCode of grid.roleCodes) {
      const effort = grid.allocations.find(item => item.phaseId === phaseId && item.roleCode === roleCode)?.effort;
      if (effort === undefined || !effort.trim() || !Number.isFinite(Number(effort)) || Number(effort) < 0) throw validationFailed('Enter non-negative effort for every selected phase and technical role. Use zero where no effort is needed.');
      const row = estimate.rows.find(item => item.id === `grid-${phaseId}-${roleCode}`);
      if (Number(effort) > 0 && (!row || !Number.isFinite(Number(row.hours)) || Math.abs(Number(row.hours) - Number(duration) * Number(effort) * 40) > 0.0001 || Number(row.hourlyRate) <= 0 || !Number.isFinite(Number(row.hourlyRate)))) throw validationFailed('Complete the matrix with a positive rate for each role with effort before submitting.');
    }
  }
  if (!estimate.rows.some(row => Number(row.hours) > 0 && Number(row.hourlyRate) > 0)) throw validationFailed('The estimate must contain positive effort and cost before submitting.');
}

export async function listEstimationVersions(opportunityId: number, ctx: any) {
  await get(opportunityId, ctx);
  const access = await accessFor(ctx);
  const versions = await repository.listEstimationVersions(opportunityId, !access.estimate);
  let users: Awaited<ReturnType<typeof userService.findUsers>> = [];
  try { users = await userService.findUsers([...new Set(versions.map(version => version.createdBy))]); } catch { /* Keep estimate history available if the user directory is temporarily unavailable. */ }
  const names = new Map(users.map(user => [user.id, userName(user)]));
  return versions.map(version => ({ ...version, createdByName: names.get(version.createdBy) ?? 'Unknown user' }));
}
export async function getEstimationVersion(opportunityId: number, estimationId: string, ctx: any) {
  await get(opportunityId, ctx);
  if (!/^[1-9]\d{0,18}$/.test(estimationId) || BigInt(estimationId) > 9223372036854775807n) throw validationFailed('Select a saved estimation.');
  const saved = await repository.findEstimationVersion(opportunityId, estimationId);
  const access = await accessFor(ctx);
  if (!saved || !access.estimate && (!saved.isSelected || saved.status !== 'SUBMITTED')) throw notFound('Saved estimation not found.');
  let creator: Awaited<ReturnType<typeof userService.findUsers>>[number] | undefined;
  try { creator = (await userService.findUsers([saved.createdBy]))[0]; } catch { /* Fall back to the user ID if the directory is temporarily unavailable. */ }
  return { ...saved, createdByName: userName(creator ?? null) };
}
export async function saveEstimationVersion(opportunityId: number, input: repository.OpportunityEstimation, name: string, requestKey: string, ctx: any, sourceVersionId?: string, sourceRevision?: number) {
  const access = await accessFor(ctx);
  const current = await get(opportunityId, ctx);
  if (!access.estimate) throw conflict('Only the Estimation Team can add or edit estimates.');
  assertEstimationWritable(current);
  if (!name?.trim() || name.trim().length > 500) throw validationFailed('Enter an estimation name of up to 500 characters.');
  if (!requestKey || requestKey.length > 100) throw validationFailed('A save request key is required.');
  if (sourceVersionId !== undefined && (!/^[1-9]\d{0,18}$/.test(sourceVersionId) || BigInt(sourceVersionId) > 9223372036854775807n || !Number.isSafeInteger(sourceRevision) || sourceRevision! < 1)) throw validationFailed('Select a saved estimation and its current revision before editing.');
  if (!sourceVersionId && sourceRevision !== undefined) throw validationFailed('Select a saved estimation to edit.');
  validateEstimationDraft(input);
  input = applyEstimationRates(input);
  validateCompletedEstimate(input);
  const total = validateEstimationDraft(input);
  return repository.saveEstimationVersion(opportunityId, { ...input, total, status: current.stageId === 4 ? 'SUBMITTED' : 'DRAFT' }, name.trim(), access.userId, requestKey, sourceVersionId, sourceRevision);
}

export async function saveEstimation(opportunityId: number, input: repository.OpportunityEstimation, ctx: any) {
  const access = await accessFor(ctx);
  const current = await get(opportunityId, ctx);
  if (!access.estimate) throw conflict('Only the Estimation Team can add or edit estimates.');
  assertEstimationWritable(current);
  validateEstimationDraft(input);
  input = applyEstimationRates(input);
  const total = validateEstimationDraft(input);
  await repository.saveEstimation(opportunityId, { ...input, status: current.stageId === 4 ? 'SUBMITTED' : 'DRAFT', assumptions: input.assumptions ?? '', total }, access.userId);
  return get(opportunityId, ctx);
}

export {
  listClients,
  list,
  get,
  create,
  createRfpIntakeOpportunity,
  updateRfpIntakeOpportunity,
  transitionWorkflow,
  update,
  assertExtractionEdit
};

export async function updateEstimationRates(opportunityId: number, estimationId: string, revision: number, rates: { roleCode: string; rate: string }[], ctx: any) {
  const access = await accessFor(ctx);
  if (!access.gateReview) throw conflict('Only the CEO can update opportunity estimation rates.');
  assertEstimationRatesWritable(await get(opportunityId, ctx));
  if (!/^[1-9]\d{0,18}$/.test(estimationId) || BigInt(estimationId) > 9223372036854775807n || !Number.isSafeInteger(revision) || revision < 1) throw validationFailed('Select a saved estimation and its current revision.');
  if (!Array.isArray(rates) || !rates.length || rates.length > 500 || new Set(rates.map(rate => rate.roleCode)).size !== rates.length || rates.some(rate =>
    typeof rate?.roleCode !== 'string' || !rate.roleCode.trim() || typeof rate.rate !== 'string' || !/^\d{1,10}(\.\d{1,4})?$/.test(rate.rate) || Number(rate.rate) <= 0)) throw validationFailed('Enter positive rates with up to four decimal places for unique technical roles.');
  return repository.updateEstimationRates(opportunityId, estimationId, revision, rates, access.userId);
}
