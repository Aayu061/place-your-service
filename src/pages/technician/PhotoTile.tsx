import { useEffect, useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { PhotoSlot, PhotoState, freshLink, isLocalPhoto } from '@/utils/photoUploads';
import { touchTarget } from './reportStyles';

const title = { before: 'Before', after: 'After' } as const;

/** One of the report's two photos: the picture from the phone, how far its upload is, and what can be done. */
export function PhotoTile({
  slot,
  photo,
  state,
  onOpen,
  onCancel,
  onPick,
  onRemove,
  onRetry,
}: {
  slot: PhotoSlot;
  /** A picture still on the phone (data URL) or the link of an uploaded one. */
  photo: string | null;
  state: PhotoState | undefined;
  /** The camera or the file chooser is being opened; `onCancel`: it was closed without a photo. */
  onOpen: () => void;
  onCancel: () => void;
  onPick: (file: File) => void;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  // A link from an earlier day no longer opens: a new one is asked for, once, to show the picture.
  const [renewed, setRenewed] = useState<{ old: string; link: string } | null>(null);
  const shown = photo && renewed?.old === photo ? renewed.link : photo;
  // React passes "cancel" on only for dialogs.
  const cancelled = useRef(onCancel);
  cancelled.current = onCancel;
  useEffect(() => {
    const field = input.current;
    const closed = () => cancelled.current();
    field?.addEventListener('cancel', closed);
    return () => field?.removeEventListener('cancel', closed);
  }, []);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
      <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-secondary)' }}>{title[slot]} Service</span>
      <input
        type="file"
        accept="image/*"
        capture="environment"
        data-photo={slot}
        ref={input}
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ''; // the same file can be chosen again
          if (file) onPick(file);
          else onCancel();
        }}
      />
      {shown ? (
        <>
          <img
            src={shown}
            alt={`${title[slot]} Service`}
            onError={() => {
              if (isLocalPhoto(photo) || !photo || renewed?.old === photo) return;
              void freshLink(photo).then((link) => setRenewed({ old: photo, link }));
            }}
            style={{ width: '100%', height: '90px', objectFit: 'cover', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-default)' }}
          />
          <PhotoStatus slot={slot} state={isLocalPhoto(photo) ? state : { status: 'uploaded' }} />
          {(state?.status === 'failed' || state?.status === 'waiting') && (
            <Button type="button" style={touchTarget} onClick={onRetry}>
              Try again
            </Button>
          )}
          <Button type="button" variant="outline" style={touchTarget} aria-label={`Remove photo, ${slot} service`} onClick={onRemove}>
            Remove photo
          </Button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => {
            onOpen();
            input.current?.click();
          }}
          style={{
            height: '90px',
            border: '1px dashed var(--border-default)',
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '4px',
            cursor: 'pointer',
            color: 'var(--text-secondary)',
            fontSize: '14px',
          }}
        >
          <Camera size={18} />
          <span>Snap {title[slot]}</span>
        </button>
      )}
    </div>
  );
}

function PhotoStatus({ slot, state }: { slot: PhotoSlot; state: PhotoState | undefined }) {
  const line = { fontSize: '14px', overflowWrap: 'anywhere' } as const;
  if (!state) return <div style={line}>Waiting to upload</div>;
  if (state.status === 'uploading') {
    return (
      <div style={line}>
        Uploading {state.percent}%
        <progress value={state.percent} max={100} aria-label={`Upload of the ${slot} photo`} style={{ width: '100%' }} />
      </div>
    );
  }
  if (state.status === 'failed') {
    return (
      <div role="alert" style={{ ...line, color: 'var(--color-error-text)', fontWeight: 700 }}>
        Not uploaded: {state.reason}
      </div>
    );
  }
  return (
    <div role="status" style={line}>
      {state.status === 'waiting' ? 'Waiting: no internet' : 'Uploaded'}
    </div>
  );
}
