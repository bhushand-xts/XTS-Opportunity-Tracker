import sanitizeHtml from 'sanitize-html';

// Scope is saved as the HTML produced by the CKEditor 5 Scope editor. Older scopes are
// plain text and are stored unchanged. Images are embedded as data: URLs, so the size
// limit below covers the text plus every image in it.
export const SCOPE_MAX_BYTES = 5 * 1024 * 1024;

const COLOR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\([\d\s.,%]+\)$/i, /^hsla?\([\d\s.,%a-z]+\)$/i, /^[a-z]{3,30}$/i];
const LENGTH = [/^-?\d+(\.\d+)?(px|pt|em|rem|%|cm|mm|in)?$/i, /^auto$/i];
const BORDER = [/^[\w\s.#%(),-]{1,100}$/];

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'sub', 'sup',
    'span', 'mark', 'a', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'figure', 'figcaption', 'img',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  ],
  allowedAttributes: {
    '*': ['style', 'class'],
    a: ['href', 'target', 'rel'],
    img: ['src', 'alt', 'width', 'height', 'srcset', 'sizes'],
    ol: ['start', 'reversed'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan', 'scope'],
    col: ['span'],
  },
  allowedClasses: {
    '*': ['table', 'image', 'image_resized', 'image-inline', 'image-style-*', 'text-tiny', 'text-small', 'text-big', 'text-huge',
      'marker-*', 'pen-*', 'ck-table-resized', 'todo-list', 'todo-list__label', 'todo-list__label__description'],
  },
  allowedStyles: {
    '*': {
      color: COLOR, 'background-color': COLOR, background: COLOR,
      'font-size': [...LENGTH, /^(xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)$/i],
      'font-family': [/^[\w\s,'"-]{1,200}$/], 'font-weight': [/^(normal|bold|bolder|lighter|\d{3})$/i],
      'font-style': [/^(normal|italic|oblique)$/i], 'text-decoration': [/^[a-z\s-]{1,60}$/i],
      'text-align': [/^(left|right|center|justify|start|end)$/i], 'vertical-align': [/^(top|middle|bottom|baseline)$/i],
      'line-height': LENGTH, 'list-style-type': [/^[a-z-]{1,30}$/i],
      width: LENGTH, height: LENGTH, 'min-width': LENGTH, 'max-width': LENGTH, 'aspect-ratio': [/^[\d\s./]{1,30}$/],
      'margin-left': LENGTH, 'padding': [/^[\d\s.a-z%-]{1,60}$/i], 'padding-left': LENGTH,
      float: [/^(left|right|none)$/i], border: BORDER, 'border-color': COLOR, 'border-style': [/^[a-z\s]{1,40}$/i],
      'border-width': [/^[\d\s.a-z%-]{1,60}$/i], 'border-collapse': [/^(collapse|separate)$/i],
    },
  },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesByTag: { img: ['http', 'https', 'data'] },
  allowProtocolRelative: false,
  transformTags: {
    a: (tagName, attribs) => ({ tagName, attribs: attribs.target === '_blank' ? { ...attribs, rel: 'noopener noreferrer' } : attribs }),
  },
  // Embedded images may only be raster pictures; SVG or other data: payloads are dropped.
  exclusiveFilter: frame => frame.tag === 'img' && /^data:/i.test(frame.attribs.src ?? '') && !/^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(frame.attribs.src),
};

const looksLikeHtml = (value: string) => /<\/?[a-z][\s\S]*>/i.test(value);

/** Cleans a Scope value before it is stored. Returns '' when it has no visible content, so an emptied editor removes the scope. */
export function sanitizeScopeHtml(value: string): string {
  if (!looksLikeHtml(value)) return value.trim(); // legacy plain-text scope: keep exactly as typed
  const clean = sanitizeHtml(value, OPTIONS).trim();
  const visibleText = sanitizeHtml(clean, { allowedTags: [], allowedAttributes: {} }).replace(/&nbsp;|\s/g, '');
  return visibleText || /<(img|table|hr)\b/i.test(clean) ? clean : '';
}

/** Cleans an RFP Q&A answer. Answers from the rich-text editor are HTML; plain-text answers are stored exactly as sent. */
export function sanitizeAnswerHtml(value: string): string {
  return looksLikeHtml(value) ? sanitizeScopeHtml(value) : value;
}
