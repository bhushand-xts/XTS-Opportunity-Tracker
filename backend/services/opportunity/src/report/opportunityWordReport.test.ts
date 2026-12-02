import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { buildOpportunityReport, opportunityReportFileName } from './opportunityWordReport';
import { reportInputError, type ReportOpportunity } from './reportModel';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function empty(): ReportOpportunity {
  return {
    id: '7', number: '', title: '', currencyCode: 'USD', estimatedValue: '', owner: null, client: null, responses: [], scope: null, estimation: null,
    form: { solicitation: {}, dates: {}, rfp: { type: null, evaluation: '', sections: [] } },
  };
}

function populated(): ReportOpportunity {
  return {
    ...empty(), number: 'OT-26-27-0007', title: 'Prime Logistics', estimatedValue: '1465.00', estimatedValueUsd: '3435.00',
    owner: { name: 'Owner Name', email: 'owner@example.test' },
    form: {
      serviceLine: 'Other', serviceLineOther: 'Logistics platforms', leadSource: '2', priority: 'HIGH', description: 'Line one.\nLine two.',
      solicitation: { reference: 'REF-1', submissionMethod: 'EMAIL', preBidMeeting: 'YES' },
      dates: { questionsDue: '2026-12-15', submissionDeadline: '2026-12-30' },
      rfp: { type: 'QUESTIONNAIRE', evaluation: 'Technical capability', sections: [] },
    },
    client: { name: 'Prime Logistics', accountTypeName: 'Commercial', primaryContact: { name: 'Philips', decisionRole: 'Other', decisionRoleOther: 'Sponsor' }, additionalContacts: [] },
    responses: [
      { title: 'Company name?', category: 'Company Overview', answer: '<p><strong>TechNova</strong></p><ol><li>One</li></ol>' },
      { title: 'Industries served?', category: 'Company Organization', answer: '' },
    ],
    scope: {
      summary: `<h2>Purpose</h2><p>Deploy the <em>platform</em>.</p><figure class="table"><table><tbody><tr><th>Area</th><td>Admin</td></tr></tbody></table></figure><figure class="image"><img src="${PNG}" alt="diagram"></figure><script>alert(1)</script>`,
      alignment: [{ text: 'Improve pipeline visibility.' }], risks: [{ description: 'Changing requirements', severity: 'HIGH' }],
    },
    estimation: {
      rows: [{ id: 'grid-1-ARCH', workItem: 'Discovery — Architect', hours: '40', people: 1, hourlyRate: '25' }],
      rates: [{ roleCode: 'ARCH', rate: '4000', rateType: 'monthly' }],
      grid: { phaseIds: [1], roleCodes: ['ARCH'], durations: [{ phaseId: 1, weeks: '1' }], allocations: [{ phaseId: 1, roleCode: 'ARCH', effort: '1' }] },
    },
  };
}

async function documentText(docx: Buffer) {
  const zip = await JSZip.loadAsync(docx);
  const xml = await zip.file('word/document.xml')!.async('string');
  const decode = (value: string) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  return { zip, text: Array.from(xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g), match => decode(match[1])).join(' ') };
}

test('includes every section of the approved format with the opportunity values and rich text', async () => {
  const { zip, text } = await documentText(await buildOpportunityReport({ opportunity: populated(), estimationVersion: { name: 'E2', version: 2, createdByName: 'Estimator', currencyCode: 'USD' } }));
  for (const heading of ['Opportunity & RFP Response', '1. Opportunity Details', '2. Client Information', 'Primary Contact', '3. RFP Type',
    '4. Solicitation & Procurement Details', 'Important Dates', '5. Section-wise Questions & Answers', '6. Scope & Assessment',
    '6.1 Project Scope', '6.2 Project Alignment', 'Risk', '7. Estimation', 'Resource allocation', 'Person-weeks', 'Cost (USD)']) {
    assert.ok(text.includes(heading), `missing heading ${heading}`);
  }
  for (const value of ['OT-26-27-0007', 'Logistics platforms', 'Referral', 'High', 'Email', 'Yes', '15-12-2026', '30-12-2026', 'Technical capability',
    'Sponsor', 'Section A: Company Overview', 'Section B: Company Organization', 'TechNova', 'Purpose', 'platform', 'Area', 'Admin',
    'Improve pipeline visibility.', 'Changing requirements', 'E2', 'Estimator', '$1,000.00']) {
    assert.ok(text.includes(value), `missing value ${value}`);
  }
  assert.ok(!text.includes('alert(1)'), 'scripts are removed by sanitizing');
  // Logo in the header plus the scope image, and no ZIP folder entries (SharePoint/OneDrive safe).
  assert.equal(Object.keys(zip.files).filter(name => name.startsWith('word/media/')).length, 2);
  assert.equal(Object.values(zip.files).some(entry => entry.dir), false);
});

test('keeps every section and label, with blank values, when the opportunity has no data', async () => {
  const { text } = await documentText(await buildOpportunityReport({ opportunity: empty(), estimationVersion: null }));
  for (const label of ['Opportunity name / title', 'Organization / account name', 'Full name', 'Selected type', 'Procurement contact',
    'RFP Questions due', 'Evaluation basis / criteria', 'Q1. Question', 'Answer', 'Risk Description', 'Estimate', 'Total effort', 'Phase']) {
    assert.ok(text.includes(label), `missing label ${label}`);
  }
});

test('names the file after the opportunity number and title', () => {
  assert.equal(opportunityReportFileName({ id: '7', number: 'OT-26-27-0007', title: 'Prime Logistics — Supply Chain / Phase 1' }),
    'OT-26-27-0007_Prime_Logistics_Supply_Chain_Phase_1_Opportunity_RFP_Report.docx');
  assert.equal(opportunityReportFileName({ id: '7', number: '', title: '' }), 'Opportunity_7_Opportunity_RFP_Report.docx');
});

test('rejects request bodies without the opportunity structure', () => {
  assert.equal(reportInputError(null), 'Opportunity details are missing.');
  assert.equal(reportInputError({ id: '7' }), 'Opportunity details are incomplete.');
  assert.equal(reportInputError(populated()), null);
});
