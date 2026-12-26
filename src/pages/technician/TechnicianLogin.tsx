import React, { useState, useEffect, useRef } from 'react';
import { KeyRound, Smartphone, LogIn, AlertCircle, ShieldCheck, MessageCircle, CheckSquare, Square } from 'lucide-react';
import { technicianApi, type TechUser } from '@/services/technicianApi';
import { getApiErrorMessage } from '@/services/api/client';
import { checkNewTechPin, storeTokenAfterPinChange } from './pinRules';
import { mainButton } from './reportStyles';
import { SaveButton } from './SaveButton';
import './tech.css';
import { COMPANY_BANK_DETAILS } from '@/config/companyPaymentDetails';

export interface TechnicianLoginProps {
  onLoginSuccess: () => void;
  onSwitchToAdmin: () => void;
}

interface PendingPinChange {
  technician: TechUser;
  oldPin: string;
  rememberMe: boolean;
}

const pinInputStyle: React.CSSProperties = {
  width: '100%',
  padding: '10px 14px',
  borderRadius: 'var(--radius-md)',
  border: '1px solid var(--border-default)',
  backgroundColor: 'var(--bg-surface-subtle)',
  color: 'var(--text-primary)',
  fontSize: 'var(--text-sm)',
  fontFamily: 'var(--font-mono)',
  letterSpacing: '0.15em',
  outline: 'none',
  boxSizing: 'border-box',
};

const SAVED_MS = 700;

/**
 * Shown after a login with a default or admin-set PIN: the technician must choose their own
 * 6-digit PIN before the portal opens. Uses the short-lived token from that login.
 */
export function SetNewPinStep({
  pending,
  onDone,
  onCancel,
}: {
  pending: PendingPinChange;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const next = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(next.current), []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const problem = checkNewTechPin(newPin, pending.oldPin);
    if (problem) {
      setError(problem);
      return;
    }
    if (newPin !== confirmPin) {
      setError('The two PINs do not match.');
      return;
    }
    try {
      setSaving(true);
      const result = (await technicianApi.updatePin(pending.oldPin, newPin)) as { updated: boolean; token?: string };
      storeTokenAfterPinChange(result?.token, pending.technician, pending.rememberMe);
      setSaved(true);
      // Long enough to be seen before the portal opens.
      next.current = setTimeout(onDone, SAVED_MS);
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, 'Could not save your new PIN. Please try again.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSave} aria-label="Set a new PIN" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      <div>
        <h2 style={{ margin: 0, fontSize: 'var(--text-base)', fontWeight: 800, color: 'var(--text-primary)' }}>Set a new PIN</h2>
        <p style={{ margin: '4px 0 0', fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
          Hi {pending.technician.name}. For your safety, choose your own 6-digit PIN before you continue. Avoid easy PINs like 123456 or 000000.
        </p>
      </div>

      {error && (
        <div
          role="alert"
          style={{
            padding: 'var(--space-3)',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--color-error-bg)',
            border: '1px solid var(--color-error-border)',
            color: 'var(--color-error-text)',
            fontSize: 'var(--text-xs)',
            display: 'flex',
            alignItems: 'flex-start',
            gap: 'var(--space-2)',
          }}
        >
          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{error}</span>
        </div>
      )}

      <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-primary)' }}>
        New 6-digit PIN
        <input
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="new-password"
          maxLength={6}
          value={newPin}
          onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
          style={pinInputStyle}
        />
      </label>
      <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-primary)' }}>
        Type the new PIN again
        <input
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="new-password"
          maxLength={6}
          value={confirmPin}
          onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
          style={pinInputStyle}
        />
      </label>

      <SaveButton
        state={saved ? 'saved' : saving ? 'saving' : 'idle'}
        label="Save new PIN and continue"
        style={{
          width: '100%',
          padding: '12px 16px',
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--color-brand)',
          color: '#ffffff',
          fontWeight: 700,
          border: 'none',
          opacity: saving ? 0.6 : 1,
          ...mainButton,
        }}
      />
      <button
        type="button"
        onClick={onCancel}
        style={{ background: 'none', border: 'none', fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', textDecoration: 'underline', cursor: 'pointer' }}
      >
        Cancel and sign out
      </button>
    </form>
  );
}

export function TechnicianLogin({ onLoginSuccess, onSwitchToAdmin }: TechnicianLoginProps) {
  const pinInputRef = useRef<HTMLInputElement>(null);
  const [identifier, setIdentifier] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('code') || '';
  });
  const [pin, setPin] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingPinChange, setPendingPinChange] = useState<PendingPinChange | null>(null);

  useEffect(() => {
    // Only auto-focus PIN on initial mount if identifier came from URL query param (?code=)
    const params = new URLSearchParams(window.location.search);
    if (params.get('code') && identifier.trim().length > 0) {
      pinInputRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanId = identifier.trim();
    if (!cleanId) {
      setError('Please enter your Technician Code or registered Mobile Number.');
      return;
    }

    if (!pin || pin.length < 4) {
      setError('Please enter your security PIN (4 to 6 digits).');
      return;
    }

    try {
      setIsSubmitting(true);
      const result = (rememberMe
        ? await technicianApi.login(cleanId, pin)
        : await technicianApi.login(cleanId, pin, false)) as { technician: TechUser; pinChangeRequired?: boolean };
      if (result?.pinChangeRequired) {
        // The token from this login only allows setting a new PIN.
        setPendingPinChange({ technician: result.technician, oldPin: pin, rememberMe });
        setPin('');
        return;
      }
      onLoginSuccess();
    } catch (err: unknown) {
      const msg = getApiErrorMessage(err, 'Login failed. Please check your credentials.');
      setError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  const helplineUrl = `https://wa.me/917977805245?text=${encodeURIComponent(
    `Hello Dispatch Desk, I need assistance logging into my Field Portal (Technician: ${identifier || 'Not entered'}).`
  )}`;

  return (
    <div
      className="tech-area"
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 'var(--space-4)',
        backgroundColor: 'var(--bg-canvas)',
        boxSizing: 'border-box',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '420px',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-4)',
        }}
      >
        {/* Brand Header */}
        <div style={{ textAlign: 'center' }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 'var(--space-3)',
              padding: '8px 18px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              boxShadow: 'var(--shadow-xs)',
              marginBottom: 'var(--space-3)',
            }}
          >
            <img
              src={COMPANY_BANK_DETAILS.extremeLogoUrl}
              alt="Extreme Sales & Services"
              style={{ width: '40px', height: '40px', objectFit: 'contain' }}
            />
            <div
              style={{
                width: '1px',
                height: '26px',
                backgroundColor: 'var(--border-default)',
              }}
            />
            <img
              src={COMPANY_BANK_DETAILS.pysLogoUrl}
              alt="Place Your Service"
              style={{ width: '40px', height: '40px', objectFit: 'contain' }}
            />
          </div>

          <h1
            style={{
              fontSize: 'var(--text-xl)',
              fontWeight: 800,
              color: 'var(--text-primary)',
              margin: '0 0 var(--space-1) 0',
              letterSpacing: '-0.02em',
            }}
          >
            Technician Field Portal
          </h1>
          <p
            style={{
              fontSize: 'var(--text-xs)',
              color: 'var(--text-secondary)',
              margin: 0,
            }}
          >
            On-Site Dispatch &amp; Service Reporting Desk
          </p>
        </div>

        {/* Login Card */}
        <div
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-lg)',
            padding: 'var(--space-6)',
            boxShadow: 'var(--shadow-lg)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-4)',
          }}
        >
          {pendingPinChange ? (
            <SetNewPinStep
              pending={pendingPinChange}
              onDone={() => {
                setPendingPinChange(null);
                onLoginSuccess();
              }}
              onCancel={() => {
                technicianApi.clearSession();
                setPendingPinChange(null);
              }}
            />
          ) : (
          <>
          {error && (
            <div
              role="alert"
              style={{
                padding: 'var(--space-3)',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--color-error-bg)',
                border: '1px solid var(--color-error-border)',
                color: 'var(--color-error-text)',
                fontSize: 'var(--text-xs)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 'var(--space-2)',
              }}
            >
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{error}</span>
            </div>
          )}

          <form
            onSubmit={handleSubmit}
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}
          >
            {/* Tech Code or Phone */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label
                style={{
                  fontSize: 'var(--text-xs)',
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                }}
              >
                Technician Code or Mobile
              </label>
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <span
                  style={{
                    position: 'absolute',
                    left: '12px',
                    color: 'var(--text-muted)',
                    display: 'flex',
                    alignItems: 'center',
                    pointerEvents: 'none',
                  }}
                >
                  <Smartphone size={16} />
                </span>
                <input
                  type="text"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="Technician Code or Mobile Number"
                  autoCapitalize="characters"
                  required
                  style={{
                    width: '100%',
                    padding: '10px 14px 10px 36px',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--border-default)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    color: 'var(--text-primary)',
                    fontSize: 'var(--text-xs)',
                    fontWeight: 600,
                    outline: 'none',
                    boxSizing: 'border-box',
                    fontFamily: 'inherit',
                  }}
                />
              </div>
            </div>

            {/* Security PIN */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label
                  style={{
                    fontSize: 'var(--text-xs)',
                    fontWeight: 600,
                    color: 'var(--text-primary)',
                  }}
                >
                  Security PIN
                </label>
              </div>
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <span
                  style={{
                    position: 'absolute',
                    left: '12px',
                    color: 'var(--text-muted)',
                    display: 'flex',
                    alignItems: 'center',
                    pointerEvents: 'none',
                  }}
                >
                  <KeyRound size={16} />
                </span>
                <input
                  ref={pinInputRef}
                  type="password"
                  value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="••••"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="current-password"
                  maxLength={6}
                  required
                  style={{
                    width: '100%',
                    padding: '10px 14px 10px 36px',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--border-default)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    color: 'var(--text-primary)',
                    fontSize: 'var(--text-sm)',
                    fontFamily: 'var(--font-mono)',
                    letterSpacing: '0.15em',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
              </div>
            </div>

            {/* Remember device checkbox */}
            <div
              onClick={() => setRememberMe(!rememberMe)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                cursor: 'pointer',
                userSelect: 'none',
                fontSize: 'var(--text-xs)',
                color: 'var(--text-secondary)',
              }}
            >
              {rememberMe ? (
                <CheckSquare size={16} color="var(--color-brand)" />
              ) : (
                <Square size={16} color="var(--text-muted)" />
              )}
              <span>Remember this device on this phone</span>
            </div>

            {/* Sign In Button */}
            <button
              type="submit"
              disabled={isSubmitting}
              style={{
                width: '100%',
                padding: '12px 16px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--color-brand)',
                color: '#ffffff',
                fontWeight: 700,
                border: 'none',
                cursor: isSubmitting ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                boxShadow: 'var(--shadow-sm)',
                opacity: isSubmitting ? 0.6 : 1,
                marginTop: 'var(--space-1)',
                ...mainButton,
              }}
            >
              {isSubmitting ? (
                <span>Signing in...</span>
              ) : (
                <>
                  <LogIn size={16} />
                  <span>Sign In to Field Desk</span>
                </>
              )}
            </button>
          </form>
          </>
          )}

          {/* Quick Help / Dispatch Desk Helpline */}
          <div
            style={{
              paddingTop: 'var(--space-3)',
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <a
              href={helplineUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                fontSize: '14px',
                color: 'var(--tech-green)',
                fontWeight: 600,
                textDecoration: 'none',
                padding: '6px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'rgba(37, 211, 102, 0.08)',
                border: '1px solid rgba(37, 211, 102, 0.2)',
              }}
            >
              <MessageCircle size={14} />
              <span>Forgot PIN or Need Help? Contact Dispatch Desk</span>
            </a>

            {/* Security Notice */}
            <div
              style={{
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                marginTop: '4px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  fontSize: '14px',
                  color: 'var(--color-success-solid, #2F7654)',
                  fontWeight: 600,
                }}
              >
                <ShieldCheck size={14} />
                <span>Isolated Field Technician Session</span>
              </div>
              <p style={{ fontSize: '14px', color: 'var(--text-muted)', margin: 0 }}>
                Authorized for Extreme Sales &amp; Services field staff only.
              </p>
            </div>
          </div>
        </div>

        {/* Back-office switch link */}
        <div style={{ textAlign: 'center' }}>
          <button
            type="button"
            onClick={onSwitchToAdmin}
            style={{
              background: 'none',
              border: 'none',
              fontSize: 'var(--text-xs)',
              color: 'var(--text-secondary)',
              textDecoration: 'underline',
              cursor: 'pointer',
              padding: '6px 12px',
            }}
          >
            Switch to Admin &amp; Back-Office Portal &rarr;
          </button>
        </div>
      </div>
    </div>
  );
}
