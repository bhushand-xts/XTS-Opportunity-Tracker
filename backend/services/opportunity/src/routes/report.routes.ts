import express, { Router } from 'express';
import cors from 'cors';
import env from '../config/env';
import { canViewOpportunityDocuments } from '../services/opportunity.service';
import { buildOpportunityReport, opportunityReportFileName } from '../report/opportunityWordReport';
import { reportInputError, type ReportEstimationVersion, type ReportOpportunity } from '../report/reportModel';

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Resolves the signed-in user from the bearer token via the user service (same check as /documents). */
async function signedInUserId(authorization: string | undefined): Promise<number | null> {
  if (!authorization?.startsWith('Bearer ')) return null;
  const response = await fetch(env.userServiceUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authorization },
    body: JSON.stringify({ query: '{ currentUserId }' }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return null;
  const result = await response.json() as { data?: { currentUserId?: number | null } };
  const id = result.data?.currentUserId;
  return id && Number.isInteger(id) ? id : null;
}

/**
 * POST /reports/opportunity-word?opportunityId=…  → the "Opportunity & RFP Response" Word document.
 *
 * The body is the opportunity exactly as the Opportunity details page shows it to this user
 * (plus the selected estimate's name/version), so the document contains only what they can see.
 * Building the .docx here means the browser downloads a normal file instead of loading the
 * Word/ZIP library, which some web filters block.
 */
export function reportRoutes(frontendOrigins: string[]): Router {
  const router = Router();
  router.use(cors({
    origin: (origin, callback) => callback(null, !origin || frontendOrigins.includes(origin)),
    allowedHeaders: ['Authorization', 'Content-Type'],
    exposedHeaders: ['Content-Disposition'],
    methods: ['POST', 'OPTIONS'],
  }));
  // Scope and answers may embed images (each field is capped at 5 MB), so allow a larger body here.
  router.post('/opportunity-word', express.json({ limit: '40mb' }), async (req, res) => {
    const opportunityId = Number(req.query.opportunityId);
    if (!Number.isSafeInteger(opportunityId) || opportunityId <= 0) {
      res.status(400).json({ message: 'Select an opportunity to download.' });
      return;
    }
    const opportunity = req.body?.opportunity as ReportOpportunity;
    const inputError = reportInputError(opportunity);
    if (inputError) { res.status(400).json({ message: inputError }); return; }
    if (Number(opportunity.id) !== opportunityId) { res.status(400).json({ message: 'The opportunity details do not match the requested opportunity.' }); return; }
    const version = (req.body?.estimationVersion ?? null) as ReportEstimationVersion | null;
    let userId: number | null;
    try { userId = await signedInUserId(req.header('authorization')); }
    catch { res.status(503).json({ message: 'Unable to verify your login. Please try again.' }); return; }
    if (!userId) { res.status(401).json({ message: 'Your login has expired. Please sign in again.' }); return; }
    // Signed in: check access to this opportunity and build the document at the same time.
    // The file is only sent once access is confirmed.
    const building = buildOpportunityReport({ opportunity, estimationVersion: version });
    building.catch(() => undefined); // handled below; avoids an unhandled rejection if access is refused
    if (!await canViewOpportunityDocuments(opportunityId, { user: { id: userId } })) {
      res.status(403).json({ message: 'You do not have access to this opportunity.' });
      return;
    }
    try {
      const docx = await building;
      const fileName = opportunityReportFileName(opportunity);
      res.setHeader('Content-Type', DOCX_TYPE);
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(docx);
    } catch (error) {
      console.error('Opportunity Word report failed', error);
      res.status(500).json({ message: 'The Word document could not be created. Please try again.' });
    }
  });
  return router;
}
