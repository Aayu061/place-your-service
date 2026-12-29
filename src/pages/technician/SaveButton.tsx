import { Check } from 'lucide-react';

export type SaveState = 'idle' | 'saving' | 'saved';

/**
 * "Saving", then "Saved" with a tick. The three sit on top of each other and only one is seen, so the button is
 * always as wide as the widest.
 */
export function SaveButton({ state, label, style }: { state: SaveState; label: string; style: React.CSSProperties }) {
  const words = { idle: label, saving: 'Saving', saved: 'Saved' };
  return (
    <button
      type="submit"
      data-save
      disabled={state !== 'idle'}
      style={{ ...style, display: 'grid', alignItems: 'center', justifyItems: 'center', cursor: state === 'idle' ? 'pointer' : 'wait' }}
    >
      {(Object.keys(words) as SaveState[]).map((key) => (
        <span
          key={key}
          data-label={key}
          style={{ gridArea: '1 / 1', display: 'flex', alignItems: 'center', gap: '6px', visibility: key === state ? 'visible' : 'hidden' }}
        >
          {key === 'saved' && <Check size={16} aria-hidden="true" />}
          {words[key]}
        </span>
      ))}
    </button>
  );
}
