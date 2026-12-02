import { useState } from 'react';
import { ArrowDown, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { EstimationVersion, OpportunityDetail } from '@xts/api-contracts';
import { useOpportunityService } from '../services/OpportunityService';

/**
 * Downloads the opportunity as a Word document ("Opportunity & RFP Response").
 * The opportunity service builds the .docx from the details already loaded for this user,
 * so it contains exactly what they are allowed to see, and the browser receives a normal file.
 */
export function DownloadOpportunityReport({ opportunity }: { opportunity: OpportunityDetail }) {
  const service = useOpportunityService();
  const [busy, setBusy] = useState(false);

  async function download() {
    if (busy) return;
    if (!service.opportunityReport) {
      toast.error('Downloading opportunity details is not available.', { id: `opportunity-report-${opportunity.id}` });
      return;
    }
    setBusy(true);
    try {
      // Name, version and author of the selected estimate, when the user can see saved estimates.
      let version: EstimationVersion | null = null;
      if (opportunity.estimation && service.estimationVersions) {
        const versions = await service.estimationVersions(opportunity.id).catch(() => [] as EstimationVersion[]);
        version = versions.find(item => item.isSelected) ?? null;
      }
      const { blob, fileName } = await service.opportunityReport(opportunity, version);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName || `Opportunity_${opportunity.number || opportunity.id}_Opportunity_RFP_Report.docx`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error('Opportunity report download failed', error);
      toast.error(error instanceof Error && error.message ? error.message : 'The Word document could not be created. Please try again.', { id: `opportunity-report-${opportunity.id}` });
    } finally {
      setBusy(false);
    }
  }

  // Shown as a download link (icon + text), not a filled button.
  return <button type="button" onClick={() => void download()} disabled={busy} aria-busy={busy}
    className="opp-download-link" title="Download the complete opportunity details as a Word document (.docx)"
    aria-label={busy ? 'Preparing opportunity details for download' : 'Download complete opportunity details as a Word document'}>
    <span className="opp-download-link-icon" aria-hidden="true">
      {busy ? <Loader2 className="size-3 animate-spin" /> : <ArrowDown className="opp-download-link-arrow size-3" strokeWidth={2.75} />}
    </span>
    <span className="opp-download-link-text">{busy ? 'Preparing…' : 'Download details'}</span>
  </button>;
}
