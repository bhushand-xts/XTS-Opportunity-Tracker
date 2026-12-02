import assert from 'node:assert/strict';
import test from 'node:test';
import { workflowEmailAudience, type WorkflowEmailAudience } from './opportunity.service';

// [stageId, subStageId] pairs are the real transitions made by each workflow button.
const step = ([stageId, subStageId]: [number, number]) => ({ stageId, subStageId });
const audience = (from: [number, number], to: [number, number], returnedForReview = false) =>
  [...workflowEmailAudience(step(from), step(to), returnedForReview)].sort();
const expected = (...members: WorkflowEmailAudience[]) => [...members].sort();

test('Sales Head review buttons', () => {
  assert.deepEqual(audience([1, 1], [2, 4]), expected('CEO'), 'Approve → Approver');
  assert.deepEqual(audience([1, 1], [1, 2]), expected('CREATOR', 'OWNER'), 'Request changes → creator and owner');
  assert.deepEqual(audience([1, 1], [1, 3]), expected('CREATOR', 'OWNER'), 'Hold → creator and owner');
  assert.deepEqual(audience([1, 1], [9, 15]), expected('CREATOR', 'OWNER', 'CEO', 'SALES_HEAD'), 'Reject → everyone involved');
});

test('Approver Go/No-Go buttons', () => {
  assert.deepEqual(audience([2, 4], [3, 7]), expected('ESTIMATION', 'SALES_HEAD'), 'Go → Estimation Team and Sales Head');
  assert.deepEqual(audience([2, 4], [2, 5]), expected('SALES_HEAD'), 'Request changes → Sales Head');
  assert.deepEqual(audience([2, 4], [2, 6]), expected('SALES_HEAD'), 'Hold → Sales Head');
  assert.deepEqual(audience([2, 4], [9, 16]), expected('SALES_HEAD', 'CREATOR', 'OWNER', 'CEO'), 'No-Go → everyone involved');
});

test('Estimation and estimate review buttons', () => {
  assert.deepEqual(audience([3, 7], [4, 8]), expected('CEO'), 'Submit estimate → Approver');
  assert.deepEqual(audience([4, 8], [5, 10]), expected('SALES_HEAD', 'ESTIMATION'), 'Approve estimate → Sales Head and Estimation Team');
  assert.deepEqual(audience([4, 8], [3, 7]), expected('ESTIMATION'), 'Request estimate changes → Estimation Team');
  assert.deepEqual(audience([4, 8], [4, 9]), expected('ESTIMATION', 'SALES_HEAD'), 'Hold estimate → Estimation Team and Sales Head');
  assert.deepEqual(audience([4, 5], [3, 7]), expected('ESTIMATION', 'SALES_HEAD'), 'Approve revision request → both teams');
  assert.deepEqual(audience([4, 5], [6, 12]), expected('SALES_HEAD', 'ESTIMATION'), 'Decline revision request → both teams');
});

test('Sales Head buttons after the estimate is approved', () => {
  const informed = expected('CREATOR', 'OWNER', 'CEO');
  assert.deepEqual(audience([5, 10], [5, 11]), informed, 'Bid submitted');
  assert.deepEqual(audience([5, 11], [6, 12]), informed, 'Under negotiation');
  assert.deepEqual(audience([10, 19], [6, 12]), informed, 'Resume negotiation');
  assert.deepEqual(audience([10, 20], [5, 11]), informed, 'Resume proposal');
  assert.deepEqual(audience([5, 11], [4, 5]), expected('CEO'), 'Negotiation needing a revised estimate → Approver');
  const outcome = expected('CREATOR', 'OWNER', 'CEO', 'SALES_HEAD');
  assert.deepEqual(audience([6, 12], [7, 13]), outcome, 'Won');
  assert.deepEqual(audience([6, 12], [8, 14]), outcome, 'Lost');
  assert.deepEqual(audience([5, 11], [7, 13]), outcome, 'Won straight after bid');
  assert.deepEqual(audience([5, 10], [9, 18]), outcome, 'Close as No-Bid');
});

test('corrections returned for review only go to the reviewer', () => {
  assert.deepEqual(audience([1, 2], [1, 1], true), expected('SALES_HEAD'));
  assert.deepEqual(audience([2, 5], [2, 4], true), expected('CEO'));
});
