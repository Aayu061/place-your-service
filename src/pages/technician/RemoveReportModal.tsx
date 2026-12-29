import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';

const touchTarget = { minHeight: '44px', fontSize: '14px' };

export function RemoveReportModal({
  isOpen,
  onKeep,
  onRemove,
}: {
  isOpen: boolean;
  onKeep: () => void;
  onRemove: () => void;
}) {
  return (
    <Modal
      isOpen={isOpen}
      onClose={onKeep}
      title="Remove from this phone?"
      maxWidth="440px"
      footer={
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px' }}>
          <Button type="button" autoFocus style={touchTarget} onClick={onKeep}>
            Keep it
          </Button>
          <Button type="button" variant="danger" style={touchTarget} onClick={onRemove}>
            Yes, remove
          </Button>
        </div>
      }
    >
      <p style={{ margin: 0, fontSize: '14px' }}>
        What you wrote for this report, with its photos and signature, is removed. It has not reached the office from
        this phone.
      </p>
    </Modal>
  );
}
