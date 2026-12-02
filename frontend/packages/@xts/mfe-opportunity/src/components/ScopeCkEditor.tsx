import 'ckeditor5/ckeditor5.css';
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { CKEditor } from '@ckeditor/ckeditor5-react';
import {
  Alignment, Autoformat, AutoLink, Base64UploadAdapter, BlockQuote, Bold, ClassicEditor, Essentials, FontBackgroundColor,
  FontColor, FontFamily, FontSize, Heading, HorizontalLine, Image, ImageCaption, ImageInsert, ImageResize, ImageStyle, ImageToolbar,
  ImageUpload, Indent, IndentBlock, Italic, Link, List, Paragraph, PasteFromOffice, RemoveFormat, Strikethrough, Subscript,
  Superscript, Table, TableCaption, TableCellProperties, TableColumnResize, TableProperties, TableToolbar, Underline,
  type EditorConfig,
} from 'ckeditor5';
import { cn } from '@xts/design-system';
import { scopeToEditorHtml } from '../lib/richText';

export interface ScopeCkEditorProps {
  value: string;
  onChange: (html: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  ariaLabel: string;
  placeholder?: string;
  describedBy?: string;
  /** Set by the editor: returns the latest HTML immediately if an update is still pending (else null). */
  flushRef?: MutableRefObject<(() => string | null) | null>;
  /** The signed-in user has no edit permission here: shows a "not allowed" cursor over the editor. */
  locked?: boolean;
}

const CONFIG: EditorConfig = {
  licenseKey: 'GPL',
  plugins: [
    Essentials, Paragraph, Heading, Bold, Italic, Underline, Strikethrough, Subscript, Superscript, FontFamily, FontSize, FontColor,
    FontBackgroundColor, Alignment, List, Indent, IndentBlock, Link, AutoLink, BlockQuote, HorizontalLine, RemoveFormat, Autoformat,
    Table, TableToolbar, TableProperties, TableCellProperties, TableColumnResize, TableCaption,
    Image, ImageToolbar, ImageCaption, ImageStyle, ImageResize, ImageUpload, ImageInsert, Base64UploadAdapter, PasteFromOffice,
  ],
  toolbar: {
    items: [
      'undo', 'redo', '|', 'heading', '|', 'fontFamily', 'fontSize', 'fontColor', 'fontBackgroundColor', '|',
      'bold', 'italic', 'underline', 'strikethrough', 'subscript', 'superscript', 'removeFormat', '|', 'alignment', '|',
      'bulletedList', 'numberedList', 'outdent', 'indent', '|', 'link', 'insertImage', 'insertTable', 'blockQuote', 'horizontalLine',
    ],
    shouldNotGroupWhenFull: false,
  },
  heading: {
    options: [
      { model: 'paragraph', title: 'Paragraph', class: 'ck-heading_paragraph' },
      { model: 'heading2', view: 'h2', title: 'Heading 1', class: 'ck-heading_heading2' },
      { model: 'heading3', view: 'h3', title: 'Heading 2', class: 'ck-heading_heading3' },
      { model: 'heading4', view: 'h4', title: 'Heading 3', class: 'ck-heading_heading4' },
    ],
  },
  // Keep the exact sizes and fonts that come from pasted Word or web content.
  fontSize: { options: [10, 12, 14, 'default', 18, 20, 24, 28, 32], supportAllValues: true },
  fontFamily: { supportAllValues: true },
  link: { addTargetToExternalLinks: true, defaultProtocol: 'https://' },
  image: {
    toolbar: ['imageTextAlternative', 'toggleImageCaption', '|', 'imageStyle:inline', 'imageStyle:block', 'imageStyle:side', '|', 'resizeImage'],
    insert: { integrations: ['upload', 'url'] },
  },
  table: {
    contentToolbar: ['tableColumn', 'tableRow', 'mergeTableCells', 'tableProperties', 'tableCellProperties', 'toggleTableCaption'],
  },
};

/** The CKEditor 5 instance used for the Scope field. Loaded on demand by ScopeEditor. */
export function ScopeCkEditor({ value, onChange, disabled, invalid, ariaLabel, placeholder, describedBy, flushRef, locked }: ScopeCkEditorProps) {
  const editorRef = useRef<ClassicEditor | null>(null);
  const lastEmitted = useRef<string | null>(null);
  // The saved value and the same content as CKEditor writes it back. They are equivalent but not
  // always the same text (the server tidies HTML on save, older values are plain text), so without
  // this, simply leaving the editor would report a change and show "Leave without saving?".
  const loaded = useRef<{ value: string; html: string } | null>(null);

  // CKEditor only reads `data` once; apply outside changes (save result, reset, refresh) explicitly.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || value === lastEmitted.current) return;
    const html = scopeToEditorHtml(value);
    if (editor.getData() !== html) editor.setData(html);
    // setData raises a change event; that is not a user edit, so drop the pending update.
    if (pending.current !== null) { window.clearTimeout(pending.current); pending.current = null; }
    loaded.current = { value, html: editor.getData() };
    lastEmitted.current = value;
  }, [value]);

  useEffect(() => {
    const editor = editorRef.current;
    const root = editor?.editing.view.document.getRoot();
    if (!editor || !root) return;
    editor.editing.view.change(writer => {
      if (invalid) writer.setAttribute('aria-invalid', 'true', root); else writer.removeAttribute('aria-invalid', root);
      if (describedBy) writer.setAttribute('aria-describedby', describedBy, root); else writer.removeAttribute('aria-describedby', root);
    });
  }, [invalid, describedBy]);

  // Reading the editor's HTML is costly once a scope holds megabytes of images, so the parent
  // is updated at most every 400 ms while typing. Save calls `flushRef` to read it immediately.
  const pending = useRef<number | null>(null);
  const emit = () => {
    if (pending.current !== null) { window.clearTimeout(pending.current); pending.current = null; }
    const editor = editorRef.current;
    if (!editor) return null;
    const data = editor.getData();
    // Unedited content is reported as the saved value itself, so it never counts as a change.
    const html = loaded.current && data === loaded.current.html ? loaded.current.value : data;
    if (html !== lastEmitted.current) { lastEmitted.current = html; onChangeRef.current(html); }
    return html;
  };
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  if (flushRef) flushRef.current = () => (pending.current !== null ? emit() : null);
  useEffect(() => () => { if (pending.current !== null) emit(); if (flushRef) flushRef.current = null; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [config] = useState<EditorConfig>(() => ({ ...CONFIG, placeholder, initialData: scopeToEditorHtml(value) }));

  return <div className={cn('opp-scope-editor rounded-md', invalid && 'opp-scope-editor--invalid', locked && 'opp-scope-editor--locked')}
    title={locked ? 'You do not have permission to edit this.' : undefined}>
    <CKEditor
      editor={ClassicEditor}
      config={config}
      disabled={disabled}
      onReady={editor => {
        editorRef.current = editor;
        lastEmitted.current = value;
        loaded.current = { value, html: editor.getData() };
        const root = editor.editing.view.document.getRoot();
        if (root) editor.editing.view.change(writer => {
          writer.setAttribute('aria-label', ariaLabel, root);
          if (describedBy) writer.setAttribute('aria-describedby', describedBy, root);
          if (invalid) writer.setAttribute('aria-invalid', 'true', root);
        });
      }}
      onChange={() => {
        if (pending.current !== null) window.clearTimeout(pending.current);
        pending.current = window.setTimeout(emit, 400);
      }}
      onBlur={() => { emit(); }}
      onAfterDestroy={() => { editorRef.current = null; }}
    />
  </div>;
}
