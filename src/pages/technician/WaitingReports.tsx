import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import type { WaitingReport } from '@/utils/reportOutbox';
import { RemoveReportModal } from './RemoveReportModal';

const touchTarget = { minHeight: '44px', fontSize: '14px' };
const box = {
  padding: '10px 12px',
  borderRadius: 'var(--radius-md)',
  border: '1px solid rgba(245, 158, 11, 0.4)',
  backgroundColor: 'rgba(245, 158, 11, 0.08)',
  fontSize: '14px',
  display: 'flex',
  flexDirection: 'column' as const,
  gap: '8px',
};

const heading: Record<WaitingReport['state'], string> = {
  waiting: 'Waiting to send.',
  signedOut: 'Not sent.',
  refused: 'Not accepted.',
  conflict: 'Not sent.',
};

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
  if (!reports.length && !sent.length) return null;

  return (
    <section aria-label="Reports not sent yet" style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '16px' }}>
      {sent.length > 0 && (
        <div
          role="status"
          style={{ ...box, border: '1px solid rgba(34, 197, 94, 0.4)', backgroundColor: 'rgba(34, 197, 94, 0.1)', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <span>{sent.map((n) => `Report ${n} was sent.`).join(' ')}</span>
          <Button type="button" variant="outline" style={touchTarget} onClick={onDismissSent}>
            OK
          </Button>
        </div>
      )}
      {reports.map((r) => (
        <div key={r.scheduleId} style={box}>
          <div style={{ fontWeight: 800, overflowWrap: 'anywhere' }}>
            Report {r.payload.manualReportNumber}
            {r.customerName && ` for ${r.customerName}`}
          </div>
          <div style={{ overflowWrap: 'anywhere' }}>
            {sending.includes(r.scheduleId) ? (
              <strong>Sending now. Keep the app open.</strong>
            ) : (
              <>
                <strong>{heading[r.state]}</strong> {r.reason}
                {r.state === 'waiting' && ' It is tried again while this app is open.'}
              </>
            )}
          </div>
          {r.onlyInMemory && (
            <div style={{ color: 'var(--color-error-text)', fontWeight: 700 }}>
              This phone could not keep it. Do not close this page until it is sent.
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {(r.state === 'waiting' || r.state === 'refused') && (
              <Button type="button" style={touchTarget} disabled={sending.includes(r.scheduleId)} onClick={() => onSendNow(r.scheduleId)}>
                {sending.includes(r.scheduleId) ? 'Sending…' : 'Send now'}
              </Button>
            )}
            {r.state === 'signedOut' && (
              <Button type="button" style={touchTarget} onClick={onSignIn}>
                Sign in again
              </Button>
            )}
            <Button type="button" variant="outline" style={touchTarget} onClick={() => onOpen(r.scheduleId)}>
              Open job
            </Button>
            {(r.state === 'refused' || r.state === 'conflict') && !sending.includes(r.scheduleId) && (
              <Button type="button" variant="outline" style={touchTarget} onClick={() => setRemoving(r.scheduleId)}>
                Remove from this phone
              </Button>
            )}
          </div>
        </div>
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
