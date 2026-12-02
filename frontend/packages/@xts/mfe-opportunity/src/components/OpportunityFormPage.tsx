import { FieldValidationContext } from './FieldValidation';
import { Check, Info } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Badge, useSetPageTitle } from '@xts/design-system';
import type { OpportunityClient, OpportunityDetail, OpportunityDraft, OpportunityLookups } from '@xts/api-contracts';
import { useOpportunityService } from '../services/OpportunityService';
import { useOpportunityAccess } from '../hooks/useOpportunityAccess';
import { useResource } from '../hooks/useResource';
import { useSave } from '../hooks/useSave';
import { useUnsaved } from '../hooks/useUnsaved';
import { newDraft, pendingSaveFieldErrors } from '../lib/workflow';
import { randomUUID } from '../lib/uuid';
import { Choice, Field, Loading, Notice, Panel, Status, options } from './ui';
import { ClientPicker } from './ClientPicker';
import { OpportunityOwnerSelect } from './OpportunityOwnerSelect';
import { RfpPreparation } from './RfpPreparation';
import { ResponseWorkspace } from './ResponseWorkspace';
import { toast } from 'sonner';

import { LEAD_SOURCES, SERVICE_LINES } from '../lib/opportunityOptions';
const EMPTY_LOOKUPS: OpportunityLookups = { currencies: [], industries: [], accountTypes: [] };
type FrankfurterRate = { rate: number };
function useUsdBudgetConversion(form: OpportunityDraft, lookups: OpportunityLookups, change: <K extends keyof OpportunityDraft>(key: K, value: OpportunityDraft[K]) => void) {
  const [rateError, setRateError] = useState('');
  const [loading, setLoading] = useState(false);
  const currency = lookups.currencies.find(item => item.id === form.currencyId);
  const amount = Number(form.estimatedValue);
  useEffect(() => {
    let active = true;
    setRateError('');
    if (!form.currencyId || !form.estimatedValue.trim() || !Number.isFinite(amount) || amount <= 0) {
      setLoading(false);
      return () => { active = false; };
    }
    const base = currency?.code?.trim().toUpperCase();
    if (!base) {
      setLoading(false);
      setRateError('The selected currency has no currency code. Refresh currency options and try again.');
      return () => { active = false; };
    }
    if (base === 'USD') {
      change('estimatedValueUsd', amount.toFixed(2));
      setLoading(false);
      return () => { active = false; };
    }
    // Do not leave an old conversion visible or saveable while a new rate is loading.
    change('estimatedValueUsd', '');
    setLoading(true);
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      try {
        const response = await fetch(`https://api.frankfurter.dev/v2/rate/${encodeURIComponent(base)}/usd`, { signal: controller.signal });
        if (!response.ok) throw new Error(`Exchange rate lookup failed (${response.status}).`);
        const rate = await response.json() as FrankfurterRate;
        const converted = amount * Number(rate.rate);
        if (!Number.isFinite(converted) || converted <= 0) throw new Error('A valid USD exchange rate was not returned.');
        if (active) {
          change('estimatedValueUsd', converted.toFixed(2));
        }
      } catch (error) {
        if (active && !(error instanceof DOMException && error.name === 'AbortError')) {
          setRateError(error instanceof Error ? error.message : 'Unable to retrieve the current USD exchange rate.');
        }
      } finally {
        if (active) setLoading(false);
      }
    }, 350);
    return () => { active = false; controller.abort(); window.clearTimeout(timeout); };
  // `change` is the stable form field setter declared by this component.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currency?.code, form.estimatedValue, amount]);
  return { rateError, loading };
}
export function OpportunityFormPage() {
  const { id } = useParams(), access = useOpportunityAccess(), service = useOpportunityService(), navigate = useNavigate(), mutation = useSave();
  const [form, setForm] = useState<OpportunityDraft>(() => newDraft(''));
  const [uploading, setUploading] = useState(false);
  // Question extraction locks the form until its results are in.
  const [extracting, setExtracting] = useState(false);
  const [baseline, setBaseline] = useState(() => JSON.stringify(form)), [saved, setSaved] = useState<OpportunityDetail>(), [client, setClient] = useState<OpportunityClient | null>(null), [validationAttempted, setValidationAttempted] = useState(false), [responseDirty, setResponseDirty] = useState(false), [saveNote, setSaveNote] = useState<string>();
  const fieldErrors = validationAttempted ? pendingSaveFieldErrors(form) : {};
  const formElement = useRef<HTMLDivElement>(null);
  const serviceLineOptions = options([...new Set([...SERVICE_LINES, ...(saved?.form.serviceLine ? [saved.form.serviceLine] : [])])]);
  const persistedId = useRef<string | null>(id ?? null);
  const creationKey = useRef(randomUUID());
  const load = useCallback((signal: AbortSignal) => service.detail(id!, signal), [service, id]);
  const detail = useResource(load, Boolean(id && access.view));
  const loadLookups = useCallback(() => service.lookups(), [service]);
  const lookupResource = useResource(loadLookups, access.view);
  const lookups = lookupResource.data ?? EMPTY_LOOKUPS;
  const applySaved = useCallback((value: OpportunityDetail) => { persistedId.current = value.id; setSaved(value); setForm(value.form); setBaseline(JSON.stringify(value.form)); setClient(value.client); }, []);
  useEffect(() => { if (detail.data) applySaved(detail.data); }, [detail.data, applySaved]);
  const dirty = JSON.stringify(form) !== baseline, confirm = useUnsaved(dirty || uploading);
  const editable = saved ? access.edit && saved.allowedActions.includes('EDIT') : access.add;
  useSetPageTitle(saved ? 'Opportunity workspace' : 'New opportunity');
  const change = <K extends keyof OpportunityDraft>(key: K, value: OpportunityDraft[K]) => setForm(f => ({ ...f, [key]: value }));
  const usdConversion = useUsdBudgetConversion(form, lookups, change);
  async function save() {
    if (!editable || uploading || extracting || usdConversion.loading || usdConversion.rateError) return;
    const errors = pendingSaveFieldErrors(form); setValidationAttempted(true);
    if (Object.keys(errors).length) {
      requestAnimationFrame(() => { const first = formElement.current?.querySelector<HTMLElement>('[aria-invalid="true"]'); first?.focus(); first?.scrollIntoView({ block: 'center', behavior: 'smooth' }); });
      return;
    }
    const identity = persistedId.current;
    const sourceStageId = saved?.stageId, sourceSubStageId = saved?.subStageId;
    await mutation.run(JSON.stringify({ identity, revision: saved?.revision, form }), key => service.save({ id: identity, expectedRevision: saved?.revision ?? null, idempotencyKey: identity ? key : creationKey.current, form }), value => {
      // Confirm the return to review from the saved server state. Either the
      // creator or an authorized Sales Head may have made the corrections.
      const reviewTarget = sourceStageId === 1 && sourceSubStageId === 2 && value.stageId === 1 && value.subStageId === 1 ? 'Sales Head' :
        sourceStageId === 2 && sourceSubStageId === 5 && value.stageId === 2 && value.subStageId === 4 ? 'CEO' : undefined;
      applySaved(value);
      if (responseDirty) { if (!id) navigate(`/opportunity/${value.id}/edit`, { replace: true }); if (responseDirty) setSaveNote('Opportunity saved. Your unsaved answer or assignment is still here; save it before leaving.'); }
      else navigate(`/opportunity?saved=${encodeURIComponent(value.id)}`);
      toast.success(reviewTarget ? `Opportunity updated and sent to ${reviewTarget} for review successfully.` : identity ? 'Opportunity updated successfully.' : 'Opportunity saved as Pending and queued for Sales Head.');
    }, null);
  }
  if (id && detail.loading && !saved) return <Loading />;
  if (id && detail.error) return <Notice error={detail.error} retry={detail.reload} />;
  if (!id && !access.add) return <Notice title="Access restricted" error="You do not have permission to create opportunities." />;
  return <FieldValidationContext.Provider value={fieldErrors}><div ref={formElement} className="opp-page opp-form-page">
    <header className="opp-form-heading">
      <h1 className="sr-only">{saved ? 'Opportunity workspace' : 'New opportunity'}</h1>
      <Link to="/opportunity" className="opp-back">← Back to Pipeline</Link>
      {saved ? <Status {...saved} /> : <Badge variant="outline">Not saved yet</Badge>}
      <p className="text-muted-foreground">{saved ? `${saved.number} · ${saved.title}` : 'Add opportunity and client details. RFP preparation is optional.'}</p>
    </header>
    {!editable && <p className="opp-notice">You do not have permission to edit this opportunity. Your permitted response actions remain available below.</p>}
    {lookupResource.error && <Notice title="Master data unavailable" error={lookupResource.error} retry={lookupResource.reload} />}
    <div className="opp-intake"><div className="space-y-3"><Panel title="Opportunity details" description="The essentials for your sales pipeline" tone="violet"><fieldset disabled={!editable || mutation.saving || extracting} className="min-w-0 space-y-3"><div className="opp-fields opp-primary-fields"><div className="opp-field-full"><Field label="Opportunity name / title" value={form.title} onChange={v => change('title', v)} required /></div><Choice searchable label="Currency" value={form.currencyId} options={lookups.currencies} onChange={v => change('currencyId', v)} required /><Field label="Client budget" type="number" min={0.01} step={0.01} value={form.estimatedValue} onChange={v => change('estimatedValue', v)} required /><Field label="Client budget (USD)" type="number" min={0.01} step={0.01} value={form.estimatedValueUsd ?? ''} onChange={() => undefined} disabled required inputClassName="disabled:opacity-100 disabled:text-slate-950 disabled:bg-slate-50 dark:disabled:text-slate-100 dark:disabled:bg-slate-900"  /><Choice searchable label="Service line" value={form.serviceLine} options={serviceLineOptions} onChange={v => change('serviceLine', v)} required />{form.serviceLine === 'Other' && <Field label="Other service line" value={form.serviceLineOther ?? ''} onChange={v => change('serviceLineOther', v)} required />}<Choice label="Priority" value={form.priority} options={[{ id: 'LOW', label: 'Low' }, { id: 'MEDIUM', label: 'Medium' }, { id: 'HIGH', label: 'High' }]} onChange={v => change('priority', v as OpportunityDraft['priority'])} required /><Choice searchable label="Lead source" value={form.leadSource} options={LEAD_SOURCES} onChange={v => change('leadSource', v)} /><OpportunityOwnerSelect value={form.ownerId} selected={saved?.owner} onChange={v => change('ownerId', v)} disabled={!editable || mutation.saving || extracting} /><div className="opp-field-full"><Field label="Description" multiline value={form.description} onChange={v => change('description', v)} /></div></div></fieldset>{usdConversion.rateError && <p role="alert" className="mt-2 text-sm text-destructive">{usdConversion.rateError}</p>}</Panel><Panel title="Client & primary contact" tone="teal"><ClientPicker selected={client} lookups={lookups} disabled={!editable || mutation.saving || extracting} canUpdate={access.clientUpdate === true} canCreate={access.clientCreate === true || saved?.allowedActions.includes('CLIENT_CREATE') === true} onSelect={selected => { setClient(selected); change('clientId', selected?.id ?? null); }} /></Panel></div>
      <Panel title="RFP type" description="Select a format: a full proposal or a fixed set of questions" tone="indigo"><RfpPreparation form={form} setForm={setForm} saved={saved} disabled={!editable || mutation.saving} onUploadingChange={setUploading} onExtractingChange={setExtracting} /></Panel>
    </div>
    {saved?.visibleModules.includes('responses') && <section className="mt-6"><h3 className="mb-2 text-lg font-semibold">Question & answer progress</h3><p className="mb-4 text-sm text-muted-foreground">Opportunity form saves and answer submissions are separate. Unsaved answers are preserved while other form sections are saved.</p><ResponseWorkspace opportunity={saved} onSaved={value => { setSaved(value); /* Do not replace the independent unsaved form draft. */ }} formDirty={dirty} onDirtyChange={setResponseDirty} /></section>}
    {saveNote && responseDirty && <p role="status" className="opp-notice mt-4">{saveNote}</p>}
    <div className="opp-savebar">
      <p role="status" className="opp-save-status text-sm text-muted-foreground"><Info className="size-3.5 shrink-0" aria-hidden="true" /><span>{uploading ? 'Uploading document...' : extracting ? 'Extracting questions… The form is locked until extraction finishes.' : mutation.saving ? (saved || id ? 'Updating opportunity…' : 'Saving opportunity…') : dirty ? 'Unsaved changes. Save when you are ready.' : saved ? 'All form changes saved' : 'Save your opportunity to continue preparing your response.'}</span></p>
      {mutation.error && <Notice error={mutation.error} />}
      <div className="opp-save-actions">
        <Button type="button" variant="outline" disabled={mutation.saving || uploading} onClick={async () => { if (await confirm()) navigate('/opportunity'); }}>Cancel</Button>
      <Button className="opp-save-primary" type="button" disabled={!editable || mutation.saving || uploading || extracting || usdConversion.loading || Boolean(usdConversion.rateError)} onClick={async () => void save()}><Check className="size-4" aria-hidden="true" />{usdConversion.loading ? 'Updating USD budget…' : mutation.saving ? (saved || id ? 'Updating…' : 'Saving…') : saved || id ? 'Update Opportunity' : 'Save Opportunity'}</Button>
      </div>
    </div>
  </div></FieldValidationContext.Provider>;
}
