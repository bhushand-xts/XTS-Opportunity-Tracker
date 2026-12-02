import 'ckeditor5/ckeditor5-content.css';
import { cn } from '@xts/design-system';
import { isRichText, sanitizeScopeHtml } from '../lib/richText';

/** Shows a saved Scope exactly as it was entered: formatting, tables and images. Older plain-text scopes keep their line breaks. */
export function RichTextContent({ value, empty, className }: { value: string; empty: string; className?: string }) {
  if (!value.trim()) return <p className={cn('text-sm text-muted-foreground', className)}>{empty}</p>;
  if (!isRichText(value)) return <p className={cn('whitespace-pre-wrap break-words text-sm', className)}>{value}</p>;
  return <div className={cn('ck-content opp-rich-text', className)} dangerouslySetInnerHTML={{ __html: sanitizeScopeHtml(value) }} />;
}
