import {
  AlignmentType, BorderStyle, Document, Footer, Header, HeadingLevel, ImageRun, LevelFormat, Packer, PageNumber, Paragraph, ShadingType, Table, TableCell,
  TableRow, TextRun, VerticalAlign, WidthType,
} from 'docx';
import JSZip from 'jszip';
import { LEAD_SOURCES, money, rowAmount, type ReportContact as Contact, type ReportEstimation as Estimation, type ReportEstimationVersion as EstimationVersion, type ReportOpportunity as OpportunityDetail } from './reportModel';
import { REPORT_LOGO_PNG_BASE64, REPORT_LOGO_SIZE } from './reportLogo';
import { BULLET_REFERENCE, CELL_MARGINS, NUMBER_REFERENCE, TABLE_BORDERS, richTextToDocx, type DocxBlock } from './richTextToDocx';

// Layout from the approved "Opportunity_RFP_Report FORMAT.docx": A4, 2 cm margins,
// Calibri 10.5 pt, label/value tables with a tinted label column.
// Top margin leaves room under the header logo so a section band never touches it.
const PAGE = { width: 11906, height: 16838, margin: 1134, top: 1500 };
const CONTENT_WIDTH = PAGE.width - PAGE.margin * 2; // 9638 twips
const LABEL_WIDTH = 3000, VALUE_WIDTH = CONTENT_WIDTH - LABEL_WIDTH;
const LABEL_FILL = 'EEF0FA', TOTAL_FILL = 'F5F6F8';
// Brand indigo for section bands and sub-headings, a soft tint for table header rows.
const ACCENT = '3B4A9E', HEADER_FILL = 'DDE2F5', LABEL_TEXT = '2B3354', MUTED = '5B6178';
const FONT = 'Calibri';

const RFP_TYPE_LABELS = { QUESTIONNAIRE: 'Questionnaire-based (fixed set of questions)', GENERIC: 'Generic RFP (full written proposal)' } as const;
const SUBMISSION_METHODS = { PORTAL: 'Online portal', EMAIL: 'Email', PHYSICAL: 'Physical submission' } as const;
const YES_NO = { UNCONFIRMED: 'To be confirmed', YES: 'Yes', NO: 'No' } as const;
const PRIORITIES = { LOW: 'Low', MEDIUM: 'Medium', HIGH: 'High' } as const;

const text = (value: unknown) => (value === null || value === undefined ? '' : String(value)).trim();

function formatDate(value: string | null | undefined) {
  const match = value && /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : '';
}

function amount(value: string | null | undefined, code: string | null | undefined) {
  if (!text(value) || !Number.isFinite(Number(value))) return '';
  return code ? money(String(value), code) : String(value);
}

type CellOptions = { fill?: string; bold?: boolean; size?: number; span?: number; color?: string; keepNext?: boolean; alignment?: (typeof AlignmentType)[keyof typeof AlignmentType] };

function cellParagraph(value: string, options: CellOptions = {}) {
  const lines = value.replace(/\r/g, '').split('\n');
  return new Paragraph({
    alignment: options.alignment, spacing: { before: 0, after: 0 }, keepNext: options.keepNext,
    children: lines.map((line, index) => new TextRun({ text: line, bold: options.bold, size: options.size, color: options.color, break: index ? 1 : undefined })),
  });
}

function cell(children: DocxBlock[] | string, width: number, options: CellOptions = {}) {
  const content = typeof children === 'string' ? [cellParagraph(children, options)] : children.length ? children : [new Paragraph({ children: [] })];
  return new TableCell({
    children: content, width: { size: width, type: WidthType.DXA }, margins: CELL_MARGINS, columnSpan: options.span, verticalAlign: VerticalAlign.CENTER,
    ...(options.fill ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill: options.fill } } : {}),
  });
}

/** Two-column label / value table, exactly like the format. Values may be text or converted rich text. */
function fieldTable(rows: [string, string | DocxBlock[]][]) {
  // Short tables of plain values stay on one page (Word keeps rows whose paragraphs "keep with next" together).
  const keepTogether = rows.length <= 12 && rows.every(([, value]) => typeof value === 'string');
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: [LABEL_WIDTH, VALUE_WIDTH], borders: TABLE_BORDERS,
    rows: rows.map(([label, value], index) => {
      const keepNext = keepTogether && index < rows.length - 1;
      return new TableRow({ cantSplit: typeof value === 'string', children: [cell(label, LABEL_WIDTH, { fill: LABEL_FILL, bold: true, color: LABEL_TEXT, keepNext }), cell(value, VALUE_WIDTH, { keepNext })] });
    }),
  });
}

/** Header row + data rows with optional shaded total row; used for risks and estimation grids. */
function gridTable(widths: number[], header: string[], rows: string[][], options: { totalRow?: string[]; firstColumnBold?: boolean; size?: number } = {}) {
  const size = options.size;
  const centre = (index: number) => index === 0 ? AlignmentType.LEFT : AlignmentType.CENTER;
  const dataRows = rows.length ? rows : [header.map(() => '')];
  // Keep short tables (and always the header with the first row, the last row with the total) on one page.
  const keepTogether = dataRows.length <= 15;
  const lastIndex = dataRows.length - 1;
  const body = dataRows.map((row, rowIndex) => new TableRow({
    cantSplit: true,
    children: row.map((value, index) => cell(value, widths[index], { bold: index === 0 && options.firstColumnBold, size, alignment: centre(index), keepNext: (keepTogether && rowIndex < lastIndex) || (rowIndex === lastIndex && Boolean(options.totalRow)) })),
  }));
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: widths, borders: TABLE_BORDERS,
    rows: [
      new TableRow({ tableHeader: true, cantSplit: true, children: header.map((value, index) => cell(value, widths[index], { fill: HEADER_FILL, bold: true, size, color: LABEL_TEXT, alignment: centre(index), keepNext: true })) }),
      ...body,
      ...(options.totalRow ? [new TableRow({ cantSplit: true, children: options.totalRow.map((value, index) => cell(value, widths[index], { fill: TOTAL_FILL, bold: true, size, alignment: centre(index) })) })] : []),
    ],
  });
}

// Section heading: solid indigo band with white text (still a real Heading 1 for Word's navigation pane).
const heading1 = (value: string) => new Paragraph({
  heading: HeadingLevel.HEADING_1, keepNext: true, keepLines: true, spacing: { before: 280, after: 120 }, indent: { left: 0, right: 0 },
  shading: { type: ShadingType.CLEAR, color: 'auto', fill: ACCENT },
  // Top/bottom only: the docx library writes left/right borders in an order Word's schema rejects.
  border: { top: { style: BorderStyle.SINGLE, size: 6, color: ACCENT, space: 3 }, bottom: { style: BorderStyle.SINGLE, size: 6, color: ACCENT, space: 3 } },
  children: [new TextRun({ text: value, color: 'FFFFFF', bold: true, size: 26 })],
});
// Sub-section heading: indigo text with a thin rule underneath.
const heading2 = (value: string) => new Paragraph({
  heading: HeadingLevel.HEADING_2, keepNext: true, keepLines: true, spacing: { before: 200, after: 80 },
  border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: HEADER_FILL, space: 2 } },
  children: [new TextRun({ text: value, color: ACCENT, bold: true, size: 23 })],
});
// Q&A section label ("Section A: …"): tinted strip so each group stands out.
const subheading = (value: string) => new Paragraph({
  keepNext: true, keepLines: true, spacing: { before: 160, after: 80 },
  shading: { type: ShadingType.CLEAR, color: 'auto', fill: LABEL_FILL },
  border: { left: { style: BorderStyle.SINGLE, size: 18, color: ACCENT, space: 4 } },
  children: [new TextRun({ text: value, bold: true, size: 22, color: LABEL_TEXT })],
});
// Separates two tables that follow each other (Word merges adjacent tables) without a visible blank line.
const gap = () => new Paragraph({ children: [], spacing: { before: 0, after: 0, line: 160, lineRule: 'exact' } });

function contactRows(contact: Contact | null | undefined): [string, string][] {
  const role = contact?.decisionRole === 'Other' ? text(contact.decisionRoleOther) || 'Other' : text(contact?.decisionRole);
  return [['Full name', text(contact?.name)], ['Title / role', text(contact?.title)], ['Email', text(contact?.email)], ['Phone', text(contact?.phone)], ['Role in decision', role]];
}

/** Section letters A, B … Z, AA, AB … */
function sectionLetter(index: number): string {
  let label = '', n = index + 1;
  while (n > 0) { const r = (n - 1) % 26; label = String.fromCharCode(65 + r) + label; n = Math.floor((n - 1) / 26); }
  return label;
}

interface EstimateTables { roleCodes: string[]; phases: { name: string; weeks: string; allocations: string[]; effort: number[]; cost: (bigint | null)[]; totalEffort: number; totalCost: bigint | null }[]; other: { name: string; weeks: string; people: string; effort: number; cost: bigint | null }[]; roleEffort: number[]; roleCost: (bigint | null)[]; totalEffort: number; totalCost: bigint | null }

/** Same figures as the Estimate tab (SavedEstimationBreakdown): phase × role allocations, person-weeks and cost. */
function estimateTables(estimation: Estimation): EstimateTables {
  const grid = estimation.grid;
  const phaseIds = grid?.phaseIds ?? [], roleCodes = grid?.roleCodes ?? [];
  const rows = new Map(estimation.rows.map(row => [row.id, row]));
  const gridIds = new Set<string>(), phaseNames = new Map<number, string>();
  const allocation = (phaseId: number, roleCode: string) => grid?.allocations.find(item => item.phaseId === phaseId && item.roleCode === roleCode)?.effort ?? '0';
  const duration = (phaseId: number) => grid?.durations.find(item => item.phaseId === phaseId)?.weeks ?? '0';
  const rowCost = (row: Estimation['rows'][number]): bigint | null => { try { return BigInt(rowAmount(row, estimation).replace('.', '')); } catch { return null; } };
  const addCost = (a: bigint | null, b: bigint | null) => a === null || b === null ? null : a + b;
  for (const phaseId of phaseIds) for (const roleCode of roleCodes) {
    const id = `grid-${phaseId}-${roleCode}`;
    gridIds.add(id);
    const name = rows.get(id)?.workItem, separator = name?.lastIndexOf(' — ') ?? -1;
    if (name && separator >= 0) phaseNames.set(phaseId, name.slice(0, separator));
  }
  const phases = phaseIds.map(phaseId => {
    const effort = roleCodes.map(roleCode => Number(duration(phaseId)) * Number(allocation(phaseId, roleCode)));
    const cost = roleCodes.map(roleCode => { const row = rows.get(`grid-${phaseId}-${roleCode}`); return row ? rowCost(row) : 0n; });
    return {
      name: phaseNames.get(phaseId) ?? `Phase ${phaseId}`, weeks: duration(phaseId), allocations: roleCodes.map(roleCode => allocation(phaseId, roleCode)),
      effort, cost, totalEffort: effort.reduce((sum, value) => sum + value, 0), totalCost: cost.reduce<bigint | null>(addCost, 0n),
    };
  });
  const other = estimation.rows.filter(row => !gridIds.has(row.id)).map(row => ({
    name: row.workItem, weeks: quantity(Number(row.hours) / 40), people: String(row.people), effort: Number(row.hours) * row.people / 40, cost: rowCost(row),
  }));
  return {
    roleCodes, phases, other,
    roleEffort: roleCodes.map((_, index) => phases.reduce((sum, phase) => sum + phase.effort[index], 0)),
    roleCost: roleCodes.map((_, index) => phases.reduce<bigint | null>((sum, phase) => addCost(sum, phase.cost[index]), 0n)),
    totalEffort: [...phases.map(phase => phase.totalEffort), ...other.map(item => item.effort)].reduce((sum, value) => sum + value, 0),
    totalCost: [...phases.map(phase => phase.totalCost), ...other.map(item => item.cost)].reduce<bigint | null>(addCost, 0n),
  };
}

function quantity(value: number) { return Number.isFinite(value) ? value.toLocaleString('en-IN', { maximumFractionDigits: 4 }) : ''; }
function centsToMoney(value: bigint | null) { return value === null ? 'Unavailable' : money(`${value / 100n}.${String(value % 100n).padStart(2, '0')}`, 'USD'); }

/** Column widths: a wider first (phase) column, the rest shared evenly; never narrower than readable. */
function gridWidths(columns: number) {
  const first = columns <= 3 ? 4238 : columns <= 6 ? 2800 : 2000;
  const rest = Math.floor((CONTENT_WIDTH - first) / Math.max(1, columns - 1));
  return [CONTENT_WIDTH - rest * (columns - 1), ...Array(columns - 1).fill(rest)];
}

function estimationSection(estimation: Estimation | null, version: EstimationVersion | null): DocxBlock[] {
  const tables = estimation ? estimateTables(estimation) : null;
  const half = CONTENT_WIDTH / 2, labelWidth = 1900, valueWidth = half - labelWidth;
  const summary: [string, string, string, string][] = [
    ['Estimate', text(version?.name), 'Version', text(version?.version)],
    ['Created by', text(version?.createdByName), 'Currency', estimation ? text(version?.currencyCode) || 'USD' : ''],
    ['Total cost', estimation ? centsToMoney(tables!.totalCost) : '', 'Total effort', tables ? `${quantity(tables.totalEffort)} person-weeks` : ''],
  ];
  const summaryTable = new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA }, columnWidths: [labelWidth, valueWidth, labelWidth, valueWidth], borders: TABLE_BORDERS,
    rows: summary.map(([l1, v1, l2, v2]) => new TableRow({ cantSplit: true, children: [cell(l1, labelWidth, { fill: LABEL_FILL, bold: true }), cell(v1, valueWidth), cell(l2, labelWidth, { fill: LABEL_FILL, bold: true }), cell(v2, valueWidth)] })),
  });
  const roles = tables?.roleCodes ?? [];
  const size = roles.length > 6 ? 17 : undefined;
  // Phase layout (as in the format) unless the saved estimate only has older free-form work items.
  const hasGrid = Boolean(tables?.phases.length) || !tables?.other.length;
  // Resource allocation: phase, duration and each role's allocation.
  const allocationHeader = hasGrid ? ['Phase', 'Duration in weeks', ...roles] : ['Work item', 'Duration in weeks', 'Resource allocation'];
  const allocationRows = hasGrid ? (tables?.phases ?? []).map(phase => [phase.name, phase.weeks, ...phase.allocations]) : (tables?.other ?? []).map(item => [item.name, item.weeks, item.people]);
  const blocks: DocxBlock[] = [
    heading1('7. Estimation'), summaryTable,
    heading2('Resource allocation'), gridTable(gridWidths(allocationHeader.length), allocationHeader, allocationRows, { size }),
  ];
  if (hasGrid && tables?.other.length) {
    blocks.push(gap(), gridTable(gridWidths(3), ['Work item', 'Duration in weeks', 'Resource allocation'], tables.other.map(item => [item.name, item.weeks, item.people])));
  }
  for (const metric of ['effort', 'cost'] as const) {
    const header = [hasGrid ? 'Phase' : 'Work item', ...roles, metric === 'effort' ? 'Total effort' : 'Total cost'];
    const format = (value: number | bigint | null) => metric === 'effort' ? quantity(value as number) : centsToMoney(value as bigint | null);
    const rows = tables ? [
      ...tables.phases.map(phase => [phase.name, ...(metric === 'effort' ? phase.effort : phase.cost).map(format), format(metric === 'effort' ? phase.totalEffort : phase.totalCost)]),
      ...tables.other.map(item => [item.name, ...roles.map(() => '—'), format(metric === 'effort' ? item.effort : item.cost)]),
    ] : [];
    const totalRow = tables ? ['Total', ...(metric === 'effort' ? tables.roleEffort : tables.roleCost).map(format), format(metric === 'effort' ? tables.totalEffort : tables.totalCost)] : undefined;
    blocks.push(heading2(metric === 'effort' ? 'Person-weeks' : 'Cost (USD)'), gridTable(gridWidths(header.length), header, rows, { totalRow, size }));
  }
  return blocks;
}

async function questionsSection(o: OpportunityDetail): Promise<DocxBlock[]> {
  const responses = o.responses ?? [];
  const questionnaire = o.form.rfp.type === 'QUESTIONNAIRE';
  const groups = new Map<string, NonNullable<OpportunityDetail['responses']>>();
  for (const response of responses) {
    const category = questionnaire ? response.category?.trim() || response.sourceReference?.trim() || 'Other' : '';
    groups.set(category, [...(groups.get(category) ?? []), response]);
  }
  const blocks: DocxBlock[] = [heading1('5. Section-wise Questions & Answers')];
  if (!responses.length) {
    blocks.push(fieldTable([['Q1. Question', ''], ['Answer', '']]));
    return blocks;
  }
  let sectionIndex = 0;
  for (const [category, items] of groups) {
    if (category) blocks.push(subheading(`Section ${sectionLetter(sectionIndex++)}: ${category}`));
    const rows: [string, string | DocxBlock[]][] = [];
    for (const [index, response] of items.entries()) {
      rows.push([`Q${index + 1}. Question`, text(response.title)]);
      rows.push(['Answer', await richTextToDocx(response.answer, VALUE_WIDTH - CELL_MARGINS.left - CELL_MARGINS.right, {}, { inCell: true })]);
    }
    blocks.push(fieldTable(rows));
  }
  return blocks;
}

async function scopeSection(o: OpportunityDetail): Promise<DocxBlock[]> {
  const scope = o.scope;
  const scopeBlocks = await richTextToDocx(scope?.summary, CONTENT_WIDTH);
  const alignment = (scope?.alignment ?? []).filter(item => text(item.text));
  const risks = (scope?.risks ?? []).filter(item => text(item.description));
  return [
    heading1('6. Scope & Assessment'),
    heading2('6.1 Project Scope'),
    ...scopeBlocks,
    heading2('6.2 Project Alignment'),
    ...alignment.map(item => new Paragraph({ numbering: { reference: BULLET_REFERENCE, level: 0 }, spacing: { after: 40 }, children: [new TextRun(text(item.text))] })),
    heading2('Risk'),
    gridTable([7338, CONTENT_WIDTH - 7338], ['Risk Description', 'Impact'], risks.map(item => [text(item.description), (item.severity && PRIORITIES[item.severity]) || text(item.severity)]), { firstColumnBold: true }),
  ];
}

export interface OpportunityReportInput {
  opportunity: OpportunityDetail;
  /** Saved version matching the selected estimate (name, version, author); null when not visible to the user. */
  estimationVersion: EstimationVersion | null;
}

/** Builds the "Opportunity & RFP Response" Word document (.docx bytes) for one opportunity. */
export async function buildOpportunityReport({ opportunity: o, estimationVersion }: OpportunityReportInput): Promise<Buffer> {
  const f = o.form, client = o.client, solicitation = f.solicitation;
  const leadSource = LEAD_SOURCES.find(source => source.id === f.leadSource)?.label ?? text(f.leadSource);
  const serviceLine = f.serviceLine === 'Other' ? text(f.serviceLineOther) || 'Other' : text(f.serviceLine);
  const questionnaire = f.rfp.type === 'QUESTIONNAIRE';
  const descriptionBlocks = await richTextToDocx(f.description, VALUE_WIDTH - CELL_MARGINS.left - CELL_MARGINS.right, {}, { inCell: true });
  const generated = new Date().toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

  const children: DocxBlock[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, spacing: { before: 0, after: 40 }, children: [new TextRun({ text: 'Opportunity & RFP Response', color: ACCENT })] }),
    new Paragraph({ spacing: { after: 40 }, children: [new TextRun({ text: 'Consolidated export of all captured opportunity, client, RFP, Q&A and estimation details', color: MUTED })] }),
    new Paragraph({
      spacing: { after: 80 }, border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: ACCENT, space: 6 } },
      children: [new TextRun({ text: [text(o.number), text(o.stageName), text(o.subStageName), `Generated ${generated}`].filter(Boolean).join('  ·  '), color: MUTED, size: 18 })],
    }),

    heading1('1. Opportunity Details'),
    fieldTable([
      ['Opportunity number', text(o.number)],
      ['Opportunity name / title', text(o.title || f.title)],
      ['Currency', text(o.currencyCode)],
      ['Client budget', amount(o.estimatedValue || f.estimatedValue, o.currencyCode)],
      ['Client budget (USD)', amount(f.estimatedValueUsd ?? o.estimatedValueUsd, 'USD')],
      ['Service line', serviceLine],
      ['Priority', f.priority ? PRIORITIES[f.priority] : ''],
      ['Lead source', leadSource],
      ['Opportunity owner', text(o.owner?.name || o.owner?.email)],
      ['Description', descriptionBlocks],
    ]),

    heading1('2. Client Information'),
    fieldTable([
      ['Organization / account name', text(client?.name)],
      ['Account type', text(client?.accountTypeName)],
      ['Sector / industry', text(client?.industryName)],
      ['Website', text(client?.website)],
      ['Street address', text(client?.streetAddress || client?.address)],
      ['Country', text(client?.country)],
      ['State / province', text(client?.stateProvince)],
      ['City', text(client?.city)],
    ]),
    heading2('Primary Contact'),
    fieldTable(contactRows(client?.primaryContact)),
    ...(client?.additionalContacts ?? []).flatMap((contact, index) => [heading2(`Additional Contact ${index + 1}`), fieldTable(contactRows(contact))]),

    heading1('3. RFP Type'),
    fieldTable([
      ['Selected type', f.rfp.type ? RFP_TYPE_LABELS[f.rfp.type] : ''],
      ...(!questionnaire && f.rfp.sections.length ? [['Proposal sections', f.rfp.sections.map((section, index) => `${index + 1}. ${text(section?.instructions)}`).join('\n')] as [string, string]] : []),
    ]),

    heading1('4. Solicitation & Procurement Details'),
    fieldTable([
      ['Solicitation / reference no.', text(solicitation.reference)],
      ['Issuing agency / department', text(solicitation.issuingAgency)],
      ['Procurement contact', text(solicitation.procurementContact)],
      ['Submission method', solicitation.submissionMethod ? SUBMISSION_METHODS[solicitation.submissionMethod] : ''],
      ['Contract term', text(solicitation.contractTerm)],
      ['Incumbent vendor', text(solicitation.incumbentVendor)],
      ['Pre-bid meeting required', solicitation.preBidMeeting ? YES_NO[solicitation.preBidMeeting] : ''],
    ]),
    heading2('Important Dates'),
    fieldTable([
      ['RFP Questions due', formatDate(f.dates.questionsDue)],
      ['Proposal Submission deadline', formatDate(f.dates.submissionDeadline || o.submissionDeadline)],
    ]),
    gap(),
    fieldTable([['Evaluation basis / criteria', text(f.rfp.evaluation)]]),

    ...await questionsSection(o),
    ...await scopeSection(o),
    ...estimationSection(o.estimation ?? null, o.estimation ? estimationVersion : null),
  ];

  const logo = Buffer.from(REPORT_LOGO_PNG_BASE64, 'base64');
  const listLevels = (format: (typeof LevelFormat)[keyof typeof LevelFormat]) => Array.from({ length: 5 }, (_, level) => ({
    level, format, text: format === LevelFormat.BULLET ? ['•', '◦', '▪', '•', '◦'][level] : `%${level + 1}.`, alignment: AlignmentType.LEFT,
    style: { paragraph: { indent: { left: 540 + level * 360, hanging: 270 } } },
  }));
  const document = new Document({
    creator: 'XTS Opportunity Tracker',
    title: `Opportunity & RFP Response — ${text(o.number)} ${text(o.title)}`.trim(),
    description: 'Consolidated export of all captured opportunity, client, RFP, Q&A and estimation details',
    styles: {
      default: {
        document: { run: { font: FONT, size: 21, color: '1F2433' }, paragraph: { spacing: { before: 0, after: 0, line: 252 } } },
        title: { run: { font: FONT, size: 40, bold: true, color: ACCENT }, paragraph: { spacing: { before: 0, after: 40 } } },
        heading1: { run: { font: FONT, size: 26, bold: true, color: 'FFFFFF' }, paragraph: { spacing: { before: 280, after: 120 }, keepNext: true, keepLines: true } },
        heading2: { run: { font: FONT, size: 23, bold: true, color: ACCENT }, paragraph: { spacing: { before: 200, after: 80 }, keepNext: true, keepLines: true } },
      },
    },
    numbering: { config: [
      { reference: BULLET_REFERENCE, levels: listLevels(LevelFormat.BULLET) },
      { reference: NUMBER_REFERENCE, levels: listLevels(LevelFormat.DECIMAL) },
    ] },
    sections: [{
      properties: { page: { size: { width: PAGE.width, height: PAGE.height }, margin: { top: PAGE.top, bottom: PAGE.margin, left: PAGE.margin, right: PAGE.margin, header: 567, footer: 567 } } },
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new ImageRun({ type: 'png', data: logo, transformation: REPORT_LOGO_SIZE, altText: { name: 'XTS logo', description: 'Xponential Technology Services', title: 'XTS logo' } })] })] }) },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], size: 18, color: '555B6E' })] })] }) },
      children,
    }],
  });
  return withoutFolderEntries(await Packer.toBuffer(document));
}

/** Word files containing ZIP folder entries can fail to open through SharePoint/OneDrive; keep only the file parts. */
async function withoutFolderEntries(docx: Buffer): Promise<Buffer> {
  const source = await JSZip.loadAsync(docx);
  const clean = new JSZip();
  for (const entry of Object.values(source.files)) {
    if (!entry.dir) clean.file(entry.name, await entry.async('uint8array'), { createFolders: false });
  }
  return clean.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Builds one small throw-away report so the first real download does not pay the one-time cost of
 * loading the Word, HTML and ZIP code paths. Called once when the service starts.
 */
export async function warmUpReportBuilder(): Promise<void> {
  await buildOpportunityReport({
    opportunity: {
      id: '0', form: { solicitation: {}, dates: {}, rfp: { type: 'QUESTIONNAIRE', evaluation: '', sections: [] } },
      responses: [{ title: 'Warm-up', answer: '<p><strong>a</strong></p><ul><li>b</li></ul><figure class="table"><table><tbody><tr><td style="text-align:center">c</td></tr></tbody></table></figure>' }],
      scope: { summary: '<p>scope</p>', alignment: [], risks: [] },
      estimation: { rows: [{ id: 'grid-1-A', workItem: 'P — A', hours: '1', people: 1, hourlyRate: '1' }], rates: [{ roleCode: 'A', rate: '1', rateType: 'monthly' }], grid: { phaseIds: [1], roleCodes: ['A'], durations: [{ phaseId: 1, weeks: '1' }], allocations: [{ phaseId: 1, roleCode: 'A', effort: '1' }] } },
    },
    estimationVersion: null,
  });
}

/** File name like "OT-26-27-0007_Cloud_migration_Opportunity_RFP_Report.docx". */
export function opportunityReportFileName(o: Pick<OpportunityDetail, 'number' | 'title' | 'id'>) {
  const safe = (value: string) => value.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '_').slice(0, 60);
  return [safe(o.number || `Opportunity_${o.id}`), safe(o.title ?? ''), 'Opportunity_RFP_Report'].filter(Boolean).join('_') + '.docx';
}
