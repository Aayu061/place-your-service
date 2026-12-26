import { Button } from '@/components/ui/Button';
import type { WaitingReport } from '@/utils/reportOutbox';
import { reportBox, touchTarget } from './reportStyles';

const heading: Record<WaitingReport['state'], string> = {
  waiting: 'Waiting to send.',
  changed: 'You changed this report.',
  signedOut: 'Not sent.',
  refused: 'Not accepted.',
  conflict: 'Not sent.',
};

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
  return (
    <div style={reportBox}>
      <div style={{ fontWeight: 800, overflowWrap: 'anywhere' }}>
        Report {r.payload.manualReportNumber}
        {r.customerName && ` for ${r.customerName}`}
      </div>
      {/* Only this is read out, not the buttons. A report still waiting does not interrupt. */}
      <div
        role={alert ? (r.state === 'waiting' ? 'status' : 'alert') : undefined}
        style={{ overflowWrap: 'anywhere' }}
      >
        {sending ? (
          <strong>Sending now. Keep the app open.</strong>
        ) : (
          <>
            <strong>{heading[r.state]}</strong>
            {/* Without "Open job" this is the open job. */}
            {r.state === 'changed' && (onOpen ? ' Open the job and press Submit to send it.' : ' Press Submit to send it.')}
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
