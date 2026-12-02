import DOMPurify from 'dompurify';

/** Scope (with embedded images) may be at most 5 MB — matches the backend limit. */
export const SCOPE_MAX_BYTES = 5 * 1024 * 1024;

/** Scopes saved by the rich-text editor are HTML; older scopes are plain text. */
export function isRichText(value: string) {
  return /<\/?[a-z][\s\S]*>/i.test(value);
}

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Turns an older plain-text scope into editor HTML, keeping its line breaks. */
export function scopeToEditorHtml(value: string) {
  if (!value || isRichText(value)) return value;
  return value.split(/\r?\n\s*\r?\n/).map(block => `<p>${escapeHtml(block).replace(/\r?\n/g, '<br>')}</p>`).join('');
}

/** Drops embedded image data (often megabytes) so text-only work stays fast; it has no visible text. */
function withoutImageData(value: string) {
  return value.replace(/\s(src|srcset)="data:[^"]*"/gi, '');
}

/** Visible text only — used for the character count and short previews. */
export function scopePlainText(value: string) {
  if (!isRichText(value)) return value;
  const doc = new DOMParser().parseFromString(withoutImageData(value), 'text/html');
  doc.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, tr, br, blockquote, figcaption').forEach(node => node.append(' '));
  return (doc.body.textContent ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

/** True when the scope has nothing visible (no text, image, table or line). */
export function scopeIsEmpty(value: string) {
  if (!isRichText(value)) return !value.trim();
  return !scopePlainText(value) && !/<(img|table|hr)\b/i.test(value);
}

/** UTF-8 size of the scope, counted in place (no multi-megabyte copy). */
export function scopeByteSize(value: string) {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

let hooked = false;
/** Removes scripts and unsafe markup before the saved scope is shown. */
export function sanitizeScopeHtml(value: string) {
  if (!hooked) {
    DOMPurify.addHook('afterSanitizeAttributes', node => {
      if (node.tagName === 'A' && node.getAttribute('target') === '_blank') node.setAttribute('rel', 'noopener noreferrer');
    });
    hooked = true;
  }
  return DOMPurify.sanitize(value, { ADD_ATTR: ['target'], FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed'] });
}
