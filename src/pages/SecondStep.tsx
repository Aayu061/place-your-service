import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { checkCode, isSetUp, startSetUp } from '@/services/secondStep';

interface SecondStepProps {
  /** After a good code. */
  onDone: () => Promise<void> | void;
}

type View = 'LOADING' | 'FAILED' | 'CODE' | 'OFFER' | 'SCAN' | 'ON';
const say = (err: unknown) => (err instanceof Error ? err.message : 'Something went wrong. Please try again.');

/** `required`: the server asked for the code. Without it: a person looks at, or starts, their own set-up. */
export const SecondStepForm: React.FC<SecondStepProps & { required: boolean }> = ({ required, onDone }) => {
  const [view, setView] = useState<View>('LOADING');
  const [setUp, setSetUp] = useState<{ picture: string; key: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (view !== 'LOADING') return;
    let current = true;
    isSetUp()
      .then((done) => current && setView(done ? (required ? 'CODE' : 'ON') : 'OFFER'))
      .catch((err) => {
        if (!current) return;
        setError(say(err));
        setView('FAILED');
      });
    return () => { current = false; };
  }, [view, required]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(say(err));
    } finally {
      setBusy(false);
    }
  };

  const start = () => run(async () => {
    const started = await startSetUp();
    setSetUp(started);
    setView(started ? 'SCAN' : 'LOADING'); // LOADING looks again what the account has
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const digits = code.replace(/\s/g, '');
    if (!/^\d{6}$/.test(digits)) {
      setError('Type the 6 numbers from the app.');
      return;
    }
    void run(async () => {
      setCode('');
      if (!(await checkCode(digits))) return setView('LOADING');
      await onDone();
      setSetUp(null);
      setView('ON');
    });
  };

  const text: React.CSSProperties = { fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', lineHeight: 1.5 };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      {view === 'LOADING' && <p role="status" style={text}>Loading…</p>}
      {view === 'FAILED' && (
        <Button variant="secondary" onClick={() => { setError(null); setView('LOADING'); }}>Try again</Button>
      )}
      {view === 'ON' && <p role="status" style={text}>The second step is on for your account.</p>}
      {view === 'OFFER' && (
        <>
          <p style={text}>
            {required ? 'Your account needs a second step. ' : ''}
            Install an authenticator app on your phone (for example Google Authenticator), then press Start.
          </p>
          <p style={text}>If you are signed in somewhere else, you will have to sign in there again.</p>
          <Button onClick={() => void start()} isLoading={busy}>Start</Button>
        </>
      )}
      {view === 'SCAN' && setUp && (
        <>
          <p style={text}>1. Scan this picture with the app.</p>
          <img src={setUp.picture} alt="Picture to scan with the authenticator app" width={200} height={200} style={{ background: '#fff', padding: 8, borderRadius: 8, alignSelf: 'center' }} />
          <p style={text}>
            On the same phone? Type this key into the app instead:{' '}
            <code style={{ wordBreak: 'break-all', userSelect: 'all' }}>{setUp.key}</code>
          </p>
          <p style={text}>2. Type the 6 numbers that the app shows.</p>
        </>
      )}
      {(view === 'CODE' || view === 'SCAN') && (
        <form onSubmit={submit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <Input
            id="second-step-code"
            label="Code from your authenticator app"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            disabled={busy}
            value={code}
            onChange={(e) => { setCode(e.target.value); setError(null); }}
          />
          <Button type="submit" isLoading={busy}>Continue</Button>
          {view === 'CODE' && <p style={text}>Lost your phone? Ask the person who looks after the system.</p>}
        </form>
      )}
      {error && <p role="alert" style={{ ...text, color: 'var(--color-danger, #ef4444)' }}>{error}</p>}
    </div>
  );
};

/** The whole page after the password, when the server asks for the code. */
export const SecondStep: React.FC<SecondStepProps & { onSignOut: () => void }> = ({ onDone, onSignOut }) => (
  <main style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'var(--space-4)', backgroundColor: 'var(--bg-canvas)' }}>
    <div className="card" style={{ width: '100%', maxWidth: '440px', padding: 'var(--space-6)' }}>
      <h1 style={{ fontSize: 'var(--text-xl)', fontWeight: 700, marginBottom: 'var(--space-4)' }}>Second sign-in step</h1>
      <SecondStepForm required onDone={onDone} />
      <Button variant="ghost" onClick={onSignOut} style={{ marginTop: 'var(--space-4)' }}>Sign out</Button>
    </div>
  </main>
);
