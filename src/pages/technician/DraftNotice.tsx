import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import type { DraftStatus } from './useReportDraft';

const savedTime = (savedAt: number) => {
  const at = new Date(savedAt);
  const time = at.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return at.toDateString() === new Date().toDateString()
    ? time
    : `${at.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, ${time}`;
};

const touchTarget = { minHeight: '44px', fontSize: '14px' };

/** Shown in the fixed bar, so that it cannot be scrolled out of sight. */
export function SaveWarning({ status }: { status: DraftStatus }) {
  if (!status || !('failed' in status)) return null;
  return (
    <div role="alert" style={{ color: 'var(--color-error-text)', fontSize: '14px', fontWeight: 700 }}>
      Not saved on this phone: {status.failed}.
    </div>
  );
}

export function DraftNotice({
  status,
  recovered,
  onDiscard,
  onRetry,
  onStartOver,
}: {
  status: DraftStatus;
  recovered: boolean;
  onDiscard: () => void;
  onRetry: () => void;
  onStartOver: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [startingOver, setStartingOver] = useState(false);

  return (
    <>
      {status && 'failed' in status && status.unreadable && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          <Button type="button" variant="outline" style={touchTarget} onClick={onRetry}>
            Try again
          </Button>
          <Button type="button" variant="outline" style={touchTarget} onClick={() => setStartingOver(true)}>
            Start over
          </Button>
        </div>
      )}
      {status && 'savedAt' in status && (
        <div role="status" style={{ color: 'var(--text-secondary)', fontSize: '14px' }}>
          Saved on this phone {savedTime(status.savedAt)}
        </div>
      )}
      {recovered && (
        <div
          style={{
            padding: '4px 12px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'rgba(59, 130, 246, 0.08)',
            border: '1px solid rgba(59, 130, 246, 0.25)',
            fontSize: '14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <span>Resumed from auto-saved draft.</span>
          <Button type="button" variant="outline" style={touchTarget} onClick={() => setAsking(true)}>
            Discard Draft
          </Button>
        </div>
      )}
      <Modal
        isOpen={startingOver}
        onClose={() => setStartingOver(false)}
        title="Start over?"
        maxWidth="440px"
        footer={
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px' }}>
            <Button type="button" autoFocus style={touchTarget} onClick={() => setStartingOver(false)}>
              Keep it
            </Button>
            <Button
              type="button"
              variant="danger"
              style={touchTarget}
              onClick={() => {
                setStartingOver(false);
                onStartOver();
              }}
            >
              Yes, start over
            </Button>
          </div>
        }
      >
        <p style={{ margin: 0, fontSize: '14px' }}>
          The draft saved earlier for this report is removed from this phone. What you see now stays and is saved.
        </p>
      </Modal>
      <Modal
        isOpen={asking}
        onClose={() => setAsking(false)}
        title="Discard this draft?"
        maxWidth="440px"
        footer={
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px' }}>
            <Button type="button" autoFocus style={touchTarget} onClick={() => setAsking(false)}>
              Keep draft
            </Button>
            <Button
              type="button"
              variant="danger"
              style={touchTarget}
              onClick={() => {
                setAsking(false);
                onDiscard();
              }}
            >
              Yes, discard
            </Button>
          </div>
        }
      >
        <p style={{ margin: 0, fontSize: '14px' }}>
          What you entered for this report, with its photos and signature, is removed. The form goes back to the job’s
          details.
        </p>
      </Modal>
    </>
  );
}
