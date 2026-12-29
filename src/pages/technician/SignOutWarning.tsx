import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';

export interface UnsentOnSignOut {
  /** Reports with a draft. */
  count: number;
  /** The open report holds changes that are not on the phone. */
  unsaved: boolean;
}

const touchTarget = { minHeight: '44px', fontSize: '14px' };

export function SignOutWarning({
  unsent,
  onStay,
  onSignOut,
}: {
  unsent: UnsentOnSignOut | null;
  onStay: () => void;
  onSignOut: () => void;
}) {
  return (
    <Modal
      isOpen={unsent !== null}
      onClose={onStay}
      title="Sign out now?"
      maxWidth="440px"
      footer={
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px' }}>
          <Button type="button" autoFocus style={touchTarget} onClick={onStay}>
            Stay signed in
          </Button>
          <Button type="button" variant="outline" style={touchTarget} onClick={onSignOut}>
            Sign out anyway
          </Button>
        </div>
      }
    >
      {unsent && (
        <div style={{ fontSize: '14px', lineHeight: 1.5 }}>
          <p style={{ margin: 0, fontWeight: 700 }}>
            {unsent.count === 1 ? '1 report is not sent.' : `${unsent.count} reports are not sent.`}
          </p>
          {unsent.unsaved ? (
            <p style={{ margin: '8px 0 0', color: 'var(--color-error-text)' }}>
              The open report could not be saved on this phone. Its latest changes will be lost if you sign out.
            </p>
          ) : (
            <p style={{ margin: '8px 0 0' }}>
              If you sign out, they stay on this phone for you. Nothing is sent while you are signed out. Drafts are
              removed after 14 days.
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}
