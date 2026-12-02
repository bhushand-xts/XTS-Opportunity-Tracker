import { useEffect, useState, type ComponentType } from 'react';
import type { ScopeCkEditorProps } from './ScopeCkEditor';

export type ScopeEditorProps = ScopeCkEditorProps;

let loaded: ComponentType<ScopeCkEditorProps> | null = null;

/**
 * Rich-text Scope editor (CKEditor 5). CKEditor is downloaded only when a Scope is opened,
 * so it does not slow down the rest of the opportunity screens.
 */
export function ScopeEditor(props: ScopeEditorProps) {
  const [Editor, setEditor] = useState<ComponentType<ScopeCkEditorProps> | null>(() => loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Editor) return;
    let active = true;
    import('./ScopeCkEditor')
      .then(module => { loaded = module.ScopeCkEditor; if (active) setEditor(() => module.ScopeCkEditor); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [Editor]);
  if (failed) return <p role="alert" className="text-sm text-destructive">The scope editor could not be loaded. Refresh the page and try again.</p>;
  if (!Editor) return <div role="status" className="flex min-h-[180px] items-center justify-center rounded-md border border-input text-sm text-muted-foreground">Loading editor…</div>;
  return <Editor {...props} />;
}
