import { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';

/* The picture is always this size. The box on screen keeps the same shape, so it is never stretched. */
const WIDTH = 340;
const HEIGHT = 140;

export interface SignaturePadProps {
  /** The signature as a PNG data URL, or null when nothing is signed. */
  value: string | null;
  onChange: (value: string | null) => void;
}

export function SignaturePad({ value, onChange }: SignaturePadProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawing = useRef(false);
  /* The value the canvas already shows, so our own strokes are not painted a second time. */
  const shownRef = useRef<string | null>(null);
  const [hasStroke, setHasStroke] = useState(false);
  /* The same as hasStroke, but readable at once by the next event, before React has rendered again. */
  const strokeRef = useRef(false);

  // Ends any stroke in progress and forgets it, so nothing of it can be painted again.
  const reset = (ctx: CanvasRenderingContext2D) => {
    isDrawing.current = false;
    strokeRef.current = false;
    setHasStroke(false);
    ctx.beginPath();
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
  };

  // Paint the stored signature again, for example after coming back from another step.
  useEffect(() => {
    if (value === shownRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    if (!value) {
      reset(ctx);
      shownRef.current = null;
      return;
    }
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    const img = new Image();
    img.onload = () => {
      ctx.drawImage(img, 0, 0, WIDTH, HEIGHT);
      shownRef.current = value;
    };
    img.src = value;
    return () => {
      img.onload = null;
    };
  }, [value]);

  const penTarget = (e: React.MouseEvent | React.TouchEvent) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return null;
    const rect = canvas.getBoundingClientRect();
    const point = 'touches' in e ? e.touches[0] : e;
    // The box on screen can be wider or narrower than the picture.
    return {
      ctx,
      x: (point.clientX - rect.left) * (canvas.width / rect.width),
      y: (point.clientY - rect.top) * (canvas.height / rect.height),
    };
  };

  const startDrawing = (e: React.MouseEvent | React.TouchEvent) => {
    isDrawing.current = true;
    const pen = penTarget(e);
    if (!pen) return;
    pen.ctx.beginPath();
    pen.ctx.moveTo(pen.x, pen.y);
    pen.ctx.strokeStyle = '#1e293b';
    pen.ctx.lineWidth = 2.5;
    pen.ctx.lineCap = 'round';
  };

  const draw = (e: React.MouseEvent | React.TouchEvent) => {
    if (!isDrawing.current) return;
    // The main button was released outside the box: this is only the pointer moving.
    if (!('touches' in e) && !(e.buttons & 1)) {
      stopDrawing();
      return;
    }
    const pen = penTarget(e);
    if (!pen) return;
    pen.ctx.lineTo(pen.x, pen.y);
    pen.ctx.stroke();
    strokeRef.current = true;
    setHasStroke(true);
  };

  // Keeps the picture. Only a drawn line counts: a tap alone is not a signature.
  const save = () => {
    const canvas = canvasRef.current;
    if (!canvas || !strokeRef.current) return;
    const url = canvas.toDataURL('image/png');
    shownRef.current = url;
    onChange(url);
  };

  const stopDrawing = () => {
    if (!isDrawing.current) return;
    isDrawing.current = false;
    save();
  };

  const clear = () => {
    const ctx = canvasRef.current?.getContext('2d');
    if (ctx) reset(ctx);
    shownRef.current = null;
    onChange(null);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <label style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>Customer Digital Signature</label>
        <button
          type="button"
          onClick={clear}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: '4px',
            minWidth: '44px',
            minHeight: '44px',
            fontSize: '14px',
            color: 'var(--text-secondary)',
            background: 'none',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          <RotateCcw size={14} />
          <span>Clear</span>
        </button>
      </div>

      <div
        style={{
          border: '1px solid var(--border-default)',
          borderRadius: 'var(--radius-md)',
          backgroundColor: '#ffffff',
          overflow: 'hidden',
          touchAction: 'none',
          position: 'relative',
          boxShadow: 'inset 0 1px 3px rgba(0,0,0,0.06)',
          width: '100%',
          maxWidth: '480px',
          alignSelf: 'center',
        }}
      >
        <canvas
          ref={canvasRef}
          width={WIDTH}
          height={HEIGHT}
          onMouseDown={startDrawing}
          onMouseMove={draw}
          onMouseUp={stopDrawing}
          // The mouse may be released outside the box, so keep the picture when it leaves.
          onMouseLeave={() => {
            if (isDrawing.current) save();
          }}
          onTouchStart={startDrawing}
          onTouchMove={draw}
          onTouchEnd={stopDrawing}
          onTouchCancel={stopDrawing}
          style={{ width: '100%', height: 'auto', aspectRatio: `${WIDTH} / ${HEIGHT}`, cursor: 'crosshair', display: 'block' }}
        />
        {!value && !hasStroke && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              pointerEvents: 'none',
              color: '#94a3b8',
              fontSize: 'var(--text-xs)',
              fontStyle: 'italic',
            }}
          >
            Customer sign with finger here
          </div>
        )}
      </div>
    </div>
  );
}
