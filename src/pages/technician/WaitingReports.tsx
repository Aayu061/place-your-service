import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import type { WaitingReport } from '@/utils/reportOutbox';
import { WaitingReportCard } from './WaitingReportCard';
import { reportBox, touchTarget } from './reportStyles';
import { RemoveReportModal } from './RemoveReportModal';

export function WaitingReports({
  reports,
  sent,
  sending,
  onSendNow,
  onOpen,
  onRemove,
  onSignIn,
  onDismissSent,
}: {
  reports: WaitingReport[];
  /** Report numbers sent since the technician area opened. */
  sent: string[];
  /** The jobs whose report is being sent now. */
  sending: string[];
  onSendNow: (scheduleId: string) => void;
  onOpen: (scheduleId: string) => void;
  onRemove: (scheduleId: string) => void;
  onSignIn: () => void;
  onDismissSent: () => void;
}) {
  const [removing, setRemoving] = useState<string | null>(null);
  const empty = !reports.length && !sent.length;

  return (
    <section
      aria-label="Reports not sent yet"
      style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: empty ? 0 : '16px' }}
    >
      {/* There before it has anything to say, or a screen reader does not announce it. */}
      <div role="status" data-live="sent">
        {sent.length > 0 && (
          <div
            style={{ ...reportBox, border: '1px solid rgba(34, 197, 94, 0.4)', backgroundColor: 'rgba(34, 197, 94, 0.1)', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
          >
            <span>{sent.map((n) => `Report ${n} was sent.`).join(' ')}</span>
            <Button type="button" variant="outline" style={touchTarget} onClick={onDismissSent}>
              OK
            </Button>
          </div>
        )}
      </div>
      {reports.map((r) => (
        <WaitingReportCard
          key={r.scheduleId}
          report={r}
          sending={sending.includes(r.scheduleId)}
          onSendNow={() => onSendNow(r.scheduleId)}
          onOpen={() => onOpen(r.scheduleId)}
          onRemove={() => setRemoving(r.scheduleId)}
          onSignIn={onSignIn}
        />
      ))}
      <RemoveReportModal
        isOpen={removing !== null}
        onKeep={() => setRemoving(null)}
        onRemove={() => {
          if (removing) onRemove(removing);
          setRemoving(null);
        }}
      />
    </section>
  );
}
