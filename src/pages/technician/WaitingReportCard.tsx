import { useEffect, useState } from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { WaitingReport, photosToUpload } from '@/utils/reportOutbox';
import { onPhotoChange } from '@/utils/photoUploads';
import { reportBox, touchTarget } from './reportStyles';

const heading: Record<WaitingReport['state'], string> = {
  waiting: 'Waiting to send.',
  changed: 'You changed this report.',
  signedOut: 'Not sent.',
  refused: 'Not accepted.',
  conflict: 'Not sent.',
};

/** How many of the report's photos still have to be uploaded. */
function usePhotosWaiting(report: WaitingReport): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let live = true;
    const look = () =>
      void photosToUpload(report).then((photos) => {
        if (live) setCount(photos.length);
      });
    look();
    // Not on every percent: looking reads the whole of each photo.
    const unsubscribe = onPhotoChange((moved) => {
      if (moved) look();
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [report]);
  return count;
}

/** One report that is not sent: what happened to it, and what the technician can do. */
export function WaitingReportCard({
  report: r,
  sending,
  alert,
  onSendNow,
  onOpen,
  onRemove,
  onSignIn,
}: {
  report: WaitingReport;
  sending: boolean;
  /** Read out at once. */
  alert?: boolean;
  onSendNow: () => void;
  onOpen?: () => void;
  onRemove: () => void;
  onSignIn?: () => void;
}) {
  const photos = usePhotosWaiting(r);
  return (
    <div style={reportBox}>
      <div style={{ display: 'flex', gap: '8px', fontWeight: 800, overflowWrap: 'anywhere' }}>
        {/* Not sent looks unlike sent, in shape and in words, not only in colour. */}
        <span data-state-icon={r.state} aria-hidden="true" style={{ flexShrink: 0, display: 'flex', paddingTop: '2px' }}>
          {r.state === 'waiting' ? <Clock size={18} /> : <AlertTriangle size={18} />}
        </span>
        <span style={{ minWidth: 0 }}>
          Report {r.payload.manualReportNumber}
          {r.customerName && ` for ${r.customerName}`}
        </span>
      </div>
      {/* Only this is read out, not the buttons. A report still waiting does not interrupt. */}
      <div
        role={alert ? (r.state === 'waiting' ? 'status' : 'alert') : undefined}
        style={{ overflowWrap: 'anywhere' }}
      >
        {photos > 0 && r.state === 'waiting' ? (
          <>
            <strong>{photos === 1 ? 'Waiting for 1 photo.' : `Waiting for ${photos} photos.`}</strong>
            {sending ? ' Keep the app open.' : ` ${r.reason} It is tried again while this app is open.`}
          </>
        ) : sending ? (
          <strong>Sending now. Keep the app open.</strong>
        ) : (
          <>
            <strong>{heading[r.state]}</strong>
            {/* Without "Open job" this is the open job. */}
            {r.state === 'changed' && (onOpen ? ' Open the job and press Send report to send it.' : ' Press Send report to send it.')}
            {' '}
            {r.reason}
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
          <Button type="button" style={touchTarget} disabled={sending} onClick={onSendNow}>
            {sending ? 'Sending…' : 'Send now'}
          </Button>
        )}
        {r.state === 'signedOut' && onSignIn && (
          <Button type="button" style={touchTarget} onClick={onSignIn}>
            Sign in again
          </Button>
        )}
        {onOpen && (
          <Button type="button" variant="outline" style={touchTarget} onClick={onOpen}>
            Open job
          </Button>
        )}
        {(r.state === 'refused' || r.state === 'conflict') && !sending && (
          <Button type="button" variant="outline" style={touchTarget} onClick={onRemove}>
            Remove from this phone
          </Button>
        )}
      </div>
    </div>
  );
}
