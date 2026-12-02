/// <reference lib="dom" />
import {
  AlignmentType, BorderStyle, ExternalHyperlink, ImageRun, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, VerticalAlign, WidthType,
  type IRunOptions, type ParagraphChild,
} from 'docx';
// The HTML is parsed on the server with linkedom (a small, fast DOM implementation); the "dom" lib above provides its types.
import { imageSize } from 'image-size';
import { DOMParser as LinkedomParser } from 'linkedom';
import { sanitizeScopeHtml } from '../lib/richText';

// DOM node types (jsdom exposes the same values as the browser).
const TEXT_NODE = 3, ELEMENT_NODE = 1;
/** Scopes and answers saved by the rich-text editor are HTML; older ones are plain text. */
const isRichText = (value: string) => /<\/?[a-z][\s\S]*>/i.test(value);

/** Word content produced from the rich-text (CKEditor) Scope and Answer fields. */
export type DocxBlock = Paragraph | Table;

export const BULLET_REFERENCE = 'report-bullets';
export const NUMBER_REFERENCE = 'report-numbers';
const TWIPS_PER_PX = 15;
const CELL_BORDER = { style: BorderStyle.SINGLE, size: 4, color: 'C9CEDB' };
export const TABLE_BORDERS = { top: CELL_BORDER, bottom: CELL_BORDER, left: CELL_BORDER, right: CELL_BORDER, insideHorizontal: CELL_BORDER, insideVertical: CELL_BORDER };
export const CELL_MARGINS = { top: 60, bottom: 60, left: 100, right: 100 };

type RunStyle = Omit<IRunOptions, 'text' | 'children' | 'break'>;
interface Context {
  /** Usable width in twips for the content being converted (page or table cell). */
  widthTwips: number;
  /** Ordered lists each restart at 1; every list gets its own numbering instance. */
  nextListInstance: () => number;
  /** Width of the enclosing CKEditor image figure as a fraction of the available width. */
  imageScale?: number;
  /** Space after each paragraph (twips): smaller inside table cells so cells do not end with a gap. */
  after: number;
  paragraph?: { alignment?: (typeof AlignmentType)[keyof typeof AlignmentType]; indentLeft?: number; numbering?: { reference: string; level: number; instance?: number } };
}

const BLOCK_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TABLE', 'FIGURE', 'FIGCAPTION', 'BLOCKQUOTE', 'PRE', 'HR', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER']);
// Headings typed inside Scope/answers stay below the report's own section (15 pt) and sub-section (12 pt) headings.
const HEADING_SIZE: Record<string, number> = { H1: 23, H2: 23, H3: 22, H4: 21, H5: 21, H6: 21 };

/** CSS colour (hex, rgb, hsl) → Word hex, or undefined when it cannot be represented. */
export function cssColorToHex(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const color = value.trim().toLowerCase();
  let match = /^#([0-9a-f]{3})$/.exec(color);
  if (match) return match[1].split('').map(c => c + c).join('').toUpperCase();
  match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(color);
  if (match) return match[1].toUpperCase();
  match = /^rgba?\(\s*([\d.]+)%?[\s,]+([\d.]+)%?[\s,]+([\d.]+)%?(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(color);
  if (match) {
    if (match[4] !== undefined && parseFloat(match[4]) === 0) return undefined;
    return [match[1], match[2], match[3]].map(v => Math.max(0, Math.min(255, Math.round(Number(v)))).toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  match = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(color);
  if (match) {
    if (match[4] !== undefined && parseFloat(match[4]) === 0) return undefined;
    const h = Number(match[1]) % 360 / 360, s = Number(match[2]) / 100, l = Number(match[3]) / 100;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const channel = (t: number) => {
      if (t < 0) t += 1; if (t > 1) t -= 1;
      const v = t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
      return Math.round(v * 255 + 1e-9).toString(16).padStart(2, '0'); // epsilon: 76.4999… must round like 76.5
    };
    return (s === 0 ? [l, l, l].map(v => Math.round(v * 255 + 1e-9).toString(16).padStart(2, '0')).join('') : channel(h + 1 / 3) + channel(h) + channel(h - 1 / 3)).toUpperCase();
  }
  const named: Record<string, string> = { black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00', orange: 'FFA500', purple: '800080', gray: '808080', grey: '808080' };
  return named[color];
}

/** CSS font-size → Word half-points. */
function fontSize(value: string | undefined): number | undefined {
  const match = value && /^([\d.]+)(px|pt|em|rem)?$/.exec(value.trim());
  if (!match) {
    const keywords: Record<string, number> = { 'xx-small': 14, 'x-small': 16, small: 19, medium: 21, large: 27, 'x-large': 32, 'xx-large': 40 };
    return value ? keywords[value.trim()] : undefined;
  }
  const n = Number(match[1]);
  const pt = match[2] === 'pt' ? n : match[2] === 'em' || match[2] === 'rem' ? n * 10.5 : n * 0.75;
  return Math.max(12, Math.min(96, Math.round(pt * 2)));
}

function alignment(el: Element) {
  const value = (el as HTMLElement).style?.textAlign;
  return value === 'center' ? AlignmentType.CENTER : value === 'right' ? AlignmentType.RIGHT : value === 'justify' ? AlignmentType.JUSTIFIED : undefined;
}

function styleFor(el: HTMLElement, base: RunStyle): RunStyle {
  const style: RunStyle = { ...base };
  const tag = el.tagName;
  if (tag === 'STRONG' || tag === 'B' || tag === 'TH') Object.assign(style, { bold: true });
  if (tag === 'EM' || tag === 'I') Object.assign(style, { italics: true });
  if (tag === 'U') Object.assign(style, { underline: {} });
  if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') Object.assign(style, { strike: true });
  if (tag === 'SUB') Object.assign(style, { subScript: true });
  if (tag === 'SUP') Object.assign(style, { superScript: true });
  if (tag === 'CODE' || tag === 'PRE') Object.assign(style, { font: 'Consolas' });
  if (tag === 'MARK') Object.assign(style, { shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'FFF59D' } });
  const css = el.style;
  if (css) {
    if (css.fontWeight === 'bold' || Number(css.fontWeight) >= 600) Object.assign(style, { bold: true });
    if (css.fontStyle === 'italic') Object.assign(style, { italics: true });
    if (css.textDecoration?.includes('underline')) Object.assign(style, { underline: {} });
    if (css.textDecoration?.includes('line-through')) Object.assign(style, { strike: true });
    const color = cssColorToHex(css.color);
    if (color) Object.assign(style, { color });
    const background = cssColorToHex(css.backgroundColor);
    if (background) Object.assign(style, { shading: { type: ShadingType.CLEAR, color: 'auto', fill: background } });
    const size = fontSize(css.fontSize);
    if (size) Object.assign(style, { size });
    const family = css.fontFamily?.split(',')[0]?.replace(/["']/g, '').trim();
    if (family) Object.assign(style, { font: family });
  }
  return style;
}

/**
 * Decodes an embedded (data: URL) PNG, JPEG, GIF or BMP image and reads its size.
 * WebP cannot be embedded in Word, so it is shown as an "[Image]" placeholder.
 */
async function loadImage(src: string): Promise<{ type: 'png' | 'jpg' | 'gif' | 'bmp'; data: Uint8Array; width: number; height: number } | null> {
  const match = /^data:image\/(png|jpe?g|gif|bmp);base64,(.+)$/i.exec(src);
  if (!match) return null;
  const data = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  const size = imageSize(data);
  if (!size.width || !size.height) return null;
  const kind = match[1].toLowerCase();
  return { type: kind === 'jpeg' || kind === 'jpg' ? 'jpg' : kind as 'png' | 'gif' | 'bmp', data, width: size.width, height: size.height };
}

async function imageRun(img: HTMLImageElement, ctx: Context): Promise<ParagraphChild> {
  const alt = img.getAttribute('alt')?.trim();
  try {
    const image = await loadImage(img.getAttribute('src') ?? '');
    if (!image) return new TextRun({ text: `[Image${alt ? `: ${alt}` : ''}]`, italics: true, color: '6B7280' });
    const maxPx = Math.max(40, Math.floor(ctx.widthTwips / TWIPS_PER_PX) - 4);
    const attrWidth = Number(img.getAttribute('width')) || image.width;
    const styleWidth = /^([\d.]+)px$/.exec(img.style?.width ?? '')?.[1];
    let width = Number(styleWidth) || attrWidth;
    if (ctx.imageScale) width = maxPx * ctx.imageScale;
    width = Math.min(width, maxPx);
    const height = Math.max(1, Math.round(width * image.height / Math.max(1, image.width)));
    return new ImageRun({ type: image.type, data: image.data, transformation: { width: Math.round(width), height }, altText: alt ? { name: alt, description: alt, title: alt } : undefined });
  } catch {
    return new TextRun({ text: `[Image${alt ? `: ${alt}` : ''}]`, italics: true, color: '6B7280' });
  }
}

async function inlineRuns(nodes: Node[], style: RunStyle, ctx: Context): Promise<ParagraphChild[]> {
  const runs: ParagraphChild[] = [];
  for (const node of nodes) {
    if (node.nodeType === TEXT_NODE) {
      const text = (node.textContent ?? '').replace(/[\t\n\r ]+/g, ' ').replace(/ /g, ' ');
      if (text) runs.push(new TextRun({ ...style, text }));
      continue;
    }
    if (node.nodeType !== ELEMENT_NODE) continue;
    const el = node as HTMLElement;
    if (el.tagName === 'BR') { runs.push(new TextRun({ ...style, break: 1 })); continue; }
    if (el.tagName === 'IMG') { runs.push(await imageRun(el as HTMLImageElement, ctx)); continue; }
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') ?? '';
      const children = (await inlineRuns(Array.from(el.childNodes), { ...style, color: '0563C1', underline: {} }, ctx)).filter((run): run is TextRun => run instanceof TextRun);
      if (/^(https?:|mailto:)/i.test(href) && children.length) runs.push(new ExternalHyperlink({ link: href, children }));
      else runs.push(...children);
      continue;
    }
    runs.push(...await inlineRuns(Array.from(el.childNodes), styleFor(el, style), ctx));
  }
  return runs;
}

/** Trims leading/trailing whitespace runs so empty markup does not create blank lines. */
function hasContent(nodes: Node[]) {
  return nodes.some(node => node.nodeType === ELEMENT_NODE ? ['IMG', 'BR'].includes((node as Element).tagName) || (node as Element).querySelector('img') !== null || Boolean(node.textContent?.replace(/ /g, ' ').trim())
    : Boolean(node.textContent?.replace(/ /g, ' ').trim()));
}

async function paragraphFrom(nodes: Node[], style: RunStyle, ctx: Context, extra: Partial<ConstructorParameters<typeof Paragraph>[0] & object> = {}): Promise<Paragraph | null> {
  if (!hasContent(nodes)) return null;
  const children = await inlineRuns(nodes, style, ctx);
  return new Paragraph({
    children,
    alignment: ctx.paragraph?.alignment,
    indent: ctx.paragraph?.indentLeft ? { left: ctx.paragraph.indentLeft } : undefined,
    numbering: ctx.paragraph?.numbering,
    spacing: { before: 0, after: ctx.after },
    ...extra,
  });
}

/** Converts a container's children: consecutive inline nodes become one paragraph, block elements convert on their own. */
async function containerBlocks(el: Element, style: RunStyle, ctx: Context): Promise<DocxBlock[]> {
  const blocks: DocxBlock[] = [];
  let pending: Node[] = [];
  const flush = async () => {
    const paragraph = await paragraphFrom(pending, style, ctx);
    if (paragraph) blocks.push(paragraph);
    pending = [];
  };
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === ELEMENT_NODE && BLOCK_TAGS.has((child as Element).tagName)) {
      await flush();
      blocks.push(...await blockElement(child as HTMLElement, style, ctx));
    } else pending.push(child);
  }
  await flush();
  return blocks;
}

async function listBlocks(list: HTMLElement, style: RunStyle, ctx: Context, level: number): Promise<DocxBlock[]> {
  const ordered = list.tagName === 'OL';
  const instance = ordered ? ctx.nextListInstance() : undefined;
  const blocks: DocxBlock[] = [];
  for (const item of Array.from(list.children).filter(child => child.tagName === 'LI')) {
    const inline: Node[] = [], nested: HTMLElement[] = [];
    for (const child of Array.from(item.childNodes)) {
      if (child.nodeType === ELEMENT_NODE && ['UL', 'OL'].includes((child as Element).tagName)) nested.push(child as HTMLElement);
      else inline.push(child);
    }
    const numbering = { reference: ordered ? NUMBER_REFERENCE : BULLET_REFERENCE, level: Math.min(level, 4), ...(instance !== undefined ? { instance } : {}) };
    const itemCtx: Context = { ...ctx, paragraph: { ...ctx.paragraph, numbering, indentLeft: undefined } };
    // Inline content (and any block paragraphs such as <p> inside the item) keeps the item's bullet.
    const blockChildren = inline.filter(node => node.nodeType === ELEMENT_NODE && BLOCK_TAGS.has((node as Element).tagName));
    if (blockChildren.length) {
      const wrapper = list.ownerDocument.createElement('div');
      inline.forEach(node => wrapper.appendChild(node.cloneNode(true)));
      const converted = await containerBlocks(wrapper, style, itemCtx);
      blocks.push(...(converted.length ? converted : [new Paragraph({ numbering, children: [] })]));
    } else {
      blocks.push(await paragraphFrom(inline, style, itemCtx) ?? new Paragraph({ numbering, children: [] }));
    }
    for (const sub of nested) blocks.push(...await listBlocks(sub, style, { ...ctx, paragraph: undefined }, level + 1));
  }
  return blocks;
}

// Table rows, cells and spans are read from the elements themselves (works with any DOM implementation).
const spanOf = (cell: Element, name: 'colspan' | 'rowspan') => Math.max(1, Math.floor(Number(cell.getAttribute(name)) || 1));
const cellsOf = (row: Element) => Array.from(row.children).filter(child => child.tagName === 'TD' || child.tagName === 'TH') as HTMLTableCellElement[];
function rowsOf(table: Element): Element[] {
  return Array.from(table.children).flatMap(child => child.tagName === 'TR' ? [child]
    : ['THEAD', 'TBODY', 'TFOOT'].includes(child.tagName) ? Array.from(child.children).filter(row => row.tagName === 'TR') : []);
}

async function tableBlock(table: HTMLTableElement, style: RunStyle, ctx: Context): Promise<DocxBlock[]> {
  const rows = rowsOf(table);
  if (!rows.length) return [];
  const columns = Math.max(1, ...rows.map(row => cellsOf(row).reduce((sum, cell) => sum + spanOf(cell, 'colspan'), 0)));
  const tableWidth = ctx.widthTwips;
  const columnWidth = Math.floor(tableWidth / columns);
  const docRows = [];
  for (const row of rows) {
    const cells = [];
    for (const cell of cellsOf(row)) {
      const span = spanOf(cell, 'colspan'), rowSpan = spanOf(cell, 'rowspan');
      const width = columnWidth * span;
      const header = cell.tagName === 'TH';
      const fill = cssColorToHex(cell.style?.backgroundColor) ?? (header ? 'EEF0FA' : undefined);
      const content = await containerBlocks(cell, header ? { ...style, bold: true } : style, { ...ctx, after: 0, widthTwips: width - CELL_MARGINS.left - CELL_MARGINS.right, paragraph: { alignment: alignment(cell) } });
      cells.push(new TableCell({
        children: content.length ? content : [new Paragraph({ children: [] })],
        width: { size: width, type: WidthType.DXA },
        columnSpan: span > 1 ? span : undefined,
        rowSpan: rowSpan > 1 ? rowSpan : undefined,
        margins: CELL_MARGINS,
        verticalAlign: VerticalAlign.CENTER,
        ...(fill ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill } } : {}),
      }));
    }
    if (cells.length) docRows.push(new TableRow({ children: cells, tableHeader: row.parentElement?.tagName === 'THEAD' }));
  }
  if (!docRows.length) return [];
  return [
    new Table({ rows: docRows, width: { size: tableWidth, type: WidthType.DXA }, columnWidths: Array(columns).fill(columnWidth), borders: TABLE_BORDERS }),
    // A paragraph must follow a table; keep it small so it reads as spacing, not a blank line.
    new Paragraph({ children: [], spacing: { before: 0, after: 0, line: Math.max(120, ctx.after * 2), lineRule: 'exact' } }),
  ];
}

async function blockElement(el: HTMLElement, style: RunStyle, ctx: Context): Promise<DocxBlock[]> {
  const tag = el.tagName;
  const align = alignment(el);
  const blockCtx: Context = { ...ctx, paragraph: { ...ctx.paragraph, ...(align ? { alignment: align } : {}) } };
  const marginLeft = /^([\d.]+)px$/.exec(el.style?.marginLeft ?? '')?.[1];
  if (marginLeft) blockCtx.paragraph = { ...blockCtx.paragraph, indentLeft: Math.round(Number(marginLeft) * TWIPS_PER_PX) };
  if (tag in HEADING_SIZE) {
    const paragraph = await paragraphFrom(Array.from(el.childNodes), { ...styleFor(el, style), bold: true, size: HEADING_SIZE[tag] }, blockCtx, { spacing: { before: 120, after: 60 }, keepNext: true });
    return paragraph ? [paragraph] : [];
  }
  if (tag === 'UL' || tag === 'OL') return listBlocks(el, style, ctx, 0);
  if (tag === 'LI') return containerBlocks(el, style, blockCtx);
  if (tag === 'TABLE') return tableBlock(el as HTMLTableElement, style, ctx);
  if (tag === 'HR') return [new Paragraph({ children: [], border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'C9CEDB', space: 1 } }, spacing: { before: 0, after: ctx.after } })];
  if (tag === 'FIGURE') {
    const pct = /^([\d.]+)%$/.exec(el.style?.width ?? '')?.[1];
    const centered = el.classList.contains('image') && !el.classList.contains('image-style-side') && !el.classList.contains('image-style-align-left') && !el.classList.contains('image-style-align-right');
    const figureCtx: Context = { ...ctx, imageScale: pct ? Math.min(1, Number(pct) / 100) : undefined, paragraph: { ...ctx.paragraph, alignment: centered ? AlignmentType.CENTER : el.classList.contains('image-style-side') ? AlignmentType.RIGHT : ctx.paragraph?.alignment } };
    if (el.classList.contains('table')) {
      const table = el.querySelector('table');
      const caption = el.querySelector(':scope > figcaption');
      const blocks = table ? await tableBlock(table, style, { ...ctx, widthTwips: pct ? Math.round(ctx.widthTwips * Math.min(1, Number(pct) / 100)) : ctx.widthTwips }) : [];
      const captionParagraph = caption ? await paragraphFrom(Array.from(caption.childNodes), { ...style, italics: true, size: 18, color: '555B6E' }, { ...ctx, paragraph: { alignment: AlignmentType.CENTER } }) : null;
      return captionParagraph ? [...blocks.slice(0, -1), captionParagraph, ...blocks.slice(-1)] : blocks;
    }
    return containerBlocks(el, style, figureCtx);
  }
  if (tag === 'FIGCAPTION') {
    const paragraph = await paragraphFrom(Array.from(el.childNodes), { ...style, italics: true, size: 18, color: '555B6E' }, { ...ctx, paragraph: { alignment: AlignmentType.CENTER } });
    return paragraph ? [paragraph] : [];
  }
  if (tag === 'BLOCKQUOTE') {
    const quoteCtx: Context = { ...blockCtx, widthTwips: ctx.widthTwips - 360, paragraph: { ...blockCtx.paragraph, indentLeft: (blockCtx.paragraph?.indentLeft ?? 0) + 360 } };
    return containerBlocks(el, { ...style, italics: true, color: '4B5563' }, quoteCtx);
  }
  if (tag === 'PRE') {
    const lines = (el.textContent ?? '').replace(/\r/g, '').split('\n');
    return [new Paragraph({
      children: lines.map((line, index) => new TextRun({ text: line, font: 'Consolas', size: 19, break: index ? 1 : undefined })),
      shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F5F6F8' }, spacing: { before: 0, after: ctx.after },
    })];
  }
  return containerBlocks(el, styleFor(el, style), blockCtx);
}

/** Plain text kept as typed: blank lines separate paragraphs, single line breaks stay line breaks. */
function plainTextBlocks(value: string, style: RunStyle, after: number): DocxBlock[] {
  const blocks = value.replace(/\r/g, '').trim().split(/\n\s*\n/).filter(block => block.trim());
  return blocks.map((block, index) => new Paragraph({
    children: block.split('\n').map((line, lineIndex) => new TextRun({ ...style, text: line, break: lineIndex ? 1 : undefined })),
    spacing: { before: 0, after: index === blocks.length - 1 ? 0 : after },
  }));
}

/**
 * Converts a Scope or Answer value (CKEditor HTML or older plain text) to Word paragraphs and tables.
 * The HTML is sanitized first with the same rules used when Scope and answers are saved.
 * `inCell` uses tighter paragraph spacing for content placed inside a table cell.
 */
export async function richTextToDocx(value: string | null | undefined, widthTwips: number, style: RunStyle = {}, options: { inCell?: boolean } = {}): Promise<DocxBlock[]> {
  if (typeof value !== 'string' || !value.trim()) return [];
  const after = options.inCell ? 60 : 100;
  if (!isRichText(value)) return plainTextBlocks(value, style, after);
  // No doctype: linkedom then places the content in <body> as expected.
  const document = parser.parseFromString(`<html><body>${sanitizeScopeHtml(value)}</body></html>`, 'text/html') as unknown as Document;
  return containerBlocks(document.body, style, { widthTwips, after, nextListInstance: () => ++listInstance });
}
const parser = new LinkedomParser();
// Unique per numbered list across the whole document, so every list restarts at 1.
let listInstance = 0;
