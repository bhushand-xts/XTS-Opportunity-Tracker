import { useState } from 'react';
import { ArrowDown, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { EstimationVersion, OpportunityDetail } from '@xts/api-contracts';
import { useOpportunityService } from '../services/OpportunityService';

/**
 * Downloads the opportunity as a Word document ("Opportunity & RFP Response").
 * Built in the browser from the details already loaded for this user, so it contains
 * exactly what they are allowed to see; the Word library loads only when clicked.
 */
export function DownloadOpportunityReport({ opportunity }: { opportunity: OpportunityDetail }) {
  const service = useOpportunityService();
  const [busy, setBusy] = useState(false);

  async function download() {
    if (busy) return;
    setBusy(true);
    try {
      // Name, version and author of the selected estimate, when the user can see saved estimates.
      let version: EstimationVersion | null = null;
      if (opportunity.estimation && service.estimationVersions) {
        const versions = await service.estimationVersions(opportunity.id).catch(() => [] as EstimationVersion[]);
        version = versions.find(item => item.isSelected) ?? null;
      }
      const { buildOpportunityReport, opportunityReportFileName } = await import('../lib/opportunityWordReport');
      const blob = await buildOpportunityReport({ opportunity, estimationVersion: version });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = opportunityReportFileName(opportunity);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error('Opportunity report download failed', error);
      toast.error('The Word document could not be created. Please try again.', { id: `opportunity-report-${opportunity.id}` });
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
