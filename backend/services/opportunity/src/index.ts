import 'dotenv/config';

import express from 'express';
import { parse, concatAST } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@apollo/server/express4';
import { buildSubgraphSchema } from '@apollo/subgraph';

import env from './config/env';
import { buildContext } from './graphql/context';
import opportunityTypes from './graphql/typeDefs/opportunity.typeDefs';
import opportunityResolvers from './graphql/resolvers/opportunity.resolver';
import { extractionRouter } from './extraction/routes';
import cors from 'cors';
import documentRoutes from './routes/document.routes';
import { reportRoutes } from './routes/report.routes';
import { warmUpReportBuilder } from './report/opportunityWordReport';
import { canUploadDocument, canUploadOpportunityDocument, canViewOpportunityDocuments } from './services/opportunity.service';

const documentFrontendOrigins = (process.env.FRONTEND_ORIGIN || 'http://localhost:3000')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);

// Opportunity & Pipeline

const base = `
  type Query { _empty: String }
  type Mutation { _empty: String }
`;

const typeDefs = [base, opportunityTypes];

const parts = [opportunityResolvers];
const resolvers = parts.reduce(
  (acc: any, p: any) => ({
    ...acc,
    ...p,
    Query: { ...acc.Query, ...(p.Query || {}) },
    Mutation: { ...acc.Mutation, ...(p.Mutation || {}) },
  }),
  { Query: {}, Mutation: {} }
);

const schema = buildSubgraphSchema([
  { typeDefs: concatAST(typeDefs.map((t: string) => parse(t))), resolvers },
]);

async function start() {
  const app = express();
  // Word report download: mounted before the global JSON parser because it accepts a larger body.
  app.use('/reports', reportRoutes(documentFrontendOrigins));
  // Rich-text Scope saves can carry embedded images (scope itself is capped at 5 MB).
  app.use(express.json({ limit: '8mb' }));
  app.use(
  '/documents',
  cors({
    origin: (origin, callback) => callback(null, !origin || documentFrontendOrigins.includes(origin)),
    allowedHeaders: ['Authorization', 'Content-Type'],
    methods: ['POST', 'GET', 'DELETE', 'OPTIONS'],
  }),
  async (req, res, next) => {
    const authorization = req.header('authorization');

    if (!authorization?.startsWith('Bearer ')) {
      res.status(401).json({ message: 'Please sign in.' });
      return;
    }

    try {
      const response = await fetch(env.userServiceUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authorization,
        },
        body: JSON.stringify({ query: '{ currentUserId }' }),
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        res.status(401).json({ message: 'Unable to verify your login.' });
        return;
      }

      const result = await response.json() as {
        data?: { currentUserId?: number | null };
      };

      const id = result.data?.currentUserId;

      if (!id || !Number.isInteger(id)) {
        res.status(401).json({ message: 'Your login has expired.' });
        return;
      }

      res.locals.userId = id;
      if (req.method === 'POST') {
        const opportunityId = Number(req.query.opportunityId);
        const allowed = Number.isInteger(opportunityId) && opportunityId > 0
          ? await canUploadOpportunityDocument(opportunityId, { user: { id } })
          : await canUploadDocument({ user: { id } });
        if (!allowed) {
          res.status(403).json({ message: 'You cannot manage opportunity documents.' });
          return;
        }
      }
      if (req.method === 'DELETE') {
        const opportunityId = Number(req.query.opportunityId);
        if (!Number.isInteger(opportunityId) || opportunityId <= 0 ||
            !await canViewOpportunityDocuments(opportunityId, { user: { id } })) {
          res.status(403).json({ message: 'You cannot manage opportunity documents.' });
          return;
        }
      }
      next();
    } catch {
      res.status(503).json({ message: 'Unable to verify upload access.' });
    }
  },
  documentRoutes
);

  const server = new ApolloServer({ schema });
  await server.start();
  app.use('/graphql', expressMiddleware(server, { context: async ({ req }) => buildContext({ req }) }));

  app.get('/health', (req, res) => res.json({ status: 'ok', service: 'opportunity' }));
  app.use('/api/question-extractions', extractionRouter);

  app.listen(env.port, () => {
    console.log('opportunity service ready on http://localhost:' + env.port + '/graphql');
    // Prepare the Word report builder in the background so the first download is fast.
    warmUpReportBuilder().catch(error => console.error('Word report warm-up failed:', error));
  });
}

start().catch((err) => {
  console.error('opportunity failed to start:', err);
  process.exit(1);
});
