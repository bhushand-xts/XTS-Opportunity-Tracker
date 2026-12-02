import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import type { EstimationVersion, OpportunityDetail } from '@xts/api-contracts';
import { fixtureOpportunity } from '../testing/fixtures';
import { buildOpportunityReport, opportunityReportFileName } from './opportunityWordReport';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
vi.stubGlobal('createImageBitmap', async () => ({ width: 400, height: 200, close() {} }));

function readBlob(blob: Blob) {
  return new Promise<ArrayBuffer>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.onerror = reject; reader.readAsArrayBuffer(blob); });
}
async function documentText(blob: Blob) {
  const zip = await JSZip.loadAsync(await readBlob(blob));
  const xml = await zip.file('word/document.xml')!.async('string');
  const decode = (value: string) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  return { zip, xml, text: Array.from(xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g), match => decode(match[1])).join(' ') };
}

function populated(): OpportunityDetail {
  const base = fixtureOpportunity();
  return {
    ...base, number: 'OT-26-27-0007', title: 'Prime Logistics', currencyCode: 'USD',
    form: { ...base.form, serviceLine: 'Other', serviceLineOther: 'Logistics platforms', leadSource: '2', priority: 'HIGH',
      solicitation: { ...base.form.solicitation, submissionMethod: 'EMAIL', preBidMeeting: 'YES' },
      dates: { ...base.form.dates, questionsDue: '2026-12-15' }, rfp: { ...base.form.rfp, type: 'QUESTIONNAIRE', evaluation: 'Technical capability' } },
    responses: [
      { ...base.responses![0], id: '1', title: 'Company name?', category: 'Company Overview', answer: '<p><strong>TechNova</strong></p><ol><li>One</li></ol>' },
      { ...base.responses![0], id: '2', title: 'Industries served?', category: 'Company Organization', answer: '' },
    ],
    scope: { revision: 1, alignment: [{ id: 'a', text: 'Improve pipeline visibility.' }], risks: [{ id: 'r', description: 'Changing requirements', severity: 'HIGH' }],
      summary: `<h2>Purpose</h2><p>Deploy the <em>platform</em>.</p><figure class="table"><table><tbody><tr><th>Area</th><td>Admin</td></tr></tbody></table></figure><figure class="image"><img src="${PNG}" alt="diagram"></figure>` },
  };
}

describe('Opportunity Word report', () => {
  it('includes every section of the approved format with the opportunity values and rich text', async () => {
    const version = { id: '9', name: 'E2', version: 2, createdByName: 'Estimator', currencyCode: 'USD', isSelected: true } as EstimationVersion;
    const { zip, text } = await documentText(await buildOpportunityReport({ opportunity: populated(), estimationVersion: version }));
    for (const heading of ['Opportunity & RFP Response', '1. Opportunity Details', '2. Client Information', 'Primary Contact', '3. RFP Type',
      '4. Solicitation & Procurement Details', 'Important Dates', '5. Section-wise Questions & Answers', '6. Scope & Assessment',
      '6.1 Project Scope', '6.2 Project Alignment', 'Risk', '7. Estimation', 'Resource allocation', 'Person-weeks', 'Cost (USD)']) {
      expect(text).toContain(heading);
    }
    for (const value of ['OT-26-27-0007', 'Logistics platforms', 'Referral', 'High', 'Email', 'Yes', '15-12-2026', 'Technical capability',
      'Section A: Company Overview', 'Section B: Company Organization', 'TechNova', 'Purpose', 'platform', 'Area', 'Admin',
      'Improve pipeline visibility.', 'Changing requirements', 'E2', 'Estimator']) {
      expect(text).toContain(value);
    }
    // Logo in the header, the scope image in the body, and no ZIP folder entries.
    expect(Object.keys(zip.files).filter(name => name.startsWith('word/media/'))).toHaveLength(2);
    expect(Object.values(zip.files).some(entry => entry.dir)).toBe(false);
  });

  it('keeps every section and label, with blank values, when the opportunity has no data', async () => {
    const base = fixtureOpportunity();
    const empty = { ...base, number: '', title: '', client: null, responses: [], scope: null, estimation: null, owner: null,
      form: { ...base.form, title: '', description: '', serviceLine: '', leadSource: '', priority: '' as const, rfp: { ...base.form.rfp, type: null, evaluation: '' } } };
    const { text } = await documentText(await buildOpportunityReport({ opportunity: empty, estimationVersion: null }));
    for (const label of ['Opportunity name / title', 'Organization / account name', 'Full name', 'Selected type', 'Procurement contact',
      'RFP Questions due', 'Evaluation basis / criteria', 'Q1. Question', 'Answer', 'Risk Description', 'Estimate', 'Total effort', 'Phase']) {
      expect(text).toContain(label);
    }
  });

  it('names the file after the opportunity number and title', () => {
    expect(opportunityReportFileName({ id: '7', number: 'OT-26-27-0007', title: 'Prime Logistics — Supply Chain / Phase 1' }))
      .toBe('OT-26-27-0007_Prime_Logistics_Supply_Chain_Phase_1_Opportunity_RFP_Report.docx');
    expect(opportunityReportFileName({ id: '7', number: '', title: '' })).toBe('Opportunity_7_Opportunity_RFP_Report.docx');
  });
});
