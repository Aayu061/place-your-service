import React, { useEffect, useState } from 'react';
import { Receipt } from 'lucide-react';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { useToast } from '@/components/ui/useToast';
import { operationsApi } from '@/services/operationsApi';
import { fieldStyle, formGridStyle, hintStyle, labelStyle, selectStyle } from '@/pages/operations/workspaceShared';
import { BILL_KIND_LABELS, parseRates, TREATMENT_LABELS, type BillKind, type GstSettings, type TaxTreatment } from '@/utils/billGst';

const KINDS: BillKind[] = ['SERVICE', 'AMC', 'OTHER'];

/**
 * S11c: GST defaults for new bills. Changing them never changes a bill that already exists:
 * every bill keeps the GST it was created with.
 */
export const GstSettingsCard: React.FC<{ canEdit: boolean }> = ({ canEdit }) => {
  const { showToast } = useToast();
  const [settings, setSettings] = useState<GstSettings | null>(null);
  const [ratesText, setRatesText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    operationsApi
      .getGstSettings()
      .then((s) => {
        setSettings(s);
        setRatesText(s.allowedRates.join(', '));
      })
      .catch(() => setError('The GST settings could not be loaded.'));
  }, []);

  if (!settings) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>GST on bills</CardTitle>
        </CardHeader>
        <CardBody>{error ?? <span role="status">Loading GST settings…</span>}</CardBody>
      </Card>
    );
  }

  const rates = parseRates(ratesText);
  const setDefault = (kind: BillKind, patch: Partial<GstSettings['defaults'][BillKind]>) =>
    setSettings({ ...settings, defaults: { ...settings.defaults, [kind]: { ...settings.defaults[kind], ...patch } } });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rates) {
      setError('Give the allowed rates as numbers above 0, for example 5, 18, 40.');
      return;
    }
    for (const kind of KINDS) {
      const d = settings.defaults[kind];
      if (d.treatment !== 'NONE' && !rates.includes(d.ratePercent)) {
        setError(`The default rate for ${BILL_KIND_LABELS[kind].toLowerCase()} (${d.ratePercent}%) is not in the allowed rates.`);
        return;
      }
    }
    setError(null);
    setSaving(true);
    try {
      const body: GstSettings = {
        homeStateCode: settings.homeStateCode,
        allowedRates: rates,
        defaults: Object.fromEntries(
          KINDS.map((k) => [k, settings.defaults[k].treatment === 'NONE' ? { treatment: 'NONE', ratePercent: 0 } : settings.defaults[k]])
        ) as GstSettings['defaults'],
      };
      const saved = await operationsApi.updateGstSettings(body);
      setSettings(saved);
      setRatesText(saved.allowedRates.join(', '));
      showToast({ type: 'success', title: 'GST settings saved', message: 'New bills use them. Existing bills keep their GST.' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The GST settings could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Receipt size={18} aria-hidden="true" /> GST on bills
          </span>
        </CardTitle>
      </CardHeader>
      <CardBody>
        <p style={{ ...hintStyle, marginTop: 0 }}>
          Defaults for new bills. Staff can change the GST on a single bill. Changing these never changes a bill that already exists.
          The rate must follow the SAC/HSN of what is sold: AC service, repair and AMC (SAC 9987) are normally 18%; spare parts sold
          separately use their own HSN rate. Use "No GST" only for a verified exemption. Have your accountant confirm these settings.
        </p>
        <form onSubmit={save} style={formGridStyle}>
          <div style={fieldStyle}>
            <label style={labelStyle} htmlFor="gst-home-state">
              Business state code (from the GSTIN)
            </label>
            <input
              id="gst-home-state"
              className="form-input"
              style={selectStyle}
              inputMode="numeric"
              maxLength={2}
              disabled={!canEdit}
              value={settings.homeStateCode}
              onChange={(e) => setSettings({ ...settings, homeStateCode: e.target.value.trim() })}
            />
          </div>
          <div style={fieldStyle}>
            <label style={labelStyle} htmlFor="gst-rates">
              Allowed GST rates (%)
            </label>
            <input
              id="gst-rates"
              className="form-input"
              style={selectStyle}
              disabled={!canEdit}
              value={ratesText}
              aria-invalid={rates ? undefined : true}
              onChange={(e) => setRatesText(e.target.value)}
            />
          </div>
          {KINDS.map((kind) => {
            const d = settings.defaults[kind];
            return (
              <React.Fragment key={kind}>
                <div style={fieldStyle}>
                  <label style={labelStyle} htmlFor={`gst-${kind}-treatment`}>
                    {BILL_KIND_LABELS[kind]}
                  </label>
                  <select
                    id={`gst-${kind}-treatment`}
                    className="form-select"
                    style={selectStyle}
                    disabled={!canEdit}
                    value={d.treatment}
                    onChange={(e) => setDefault(kind, { treatment: e.target.value as TaxTreatment, ratePercent: d.ratePercent || (rates?.[rates.length - 1] ?? 18) })}
                  >
                    {(Object.keys(TREATMENT_LABELS) as TaxTreatment[]).map((t) => (
                      <option key={t} value={t}>
                        {TREATMENT_LABELS[t]}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={fieldStyle}>
                  <label style={labelStyle} htmlFor={`gst-${kind}-rate`}>
                    {BILL_KIND_LABELS[kind]}: rate
                  </label>
                  <select
                    id={`gst-${kind}-rate`}
                    className="form-select"
                    style={selectStyle}
                    disabled={!canEdit || d.treatment === 'NONE'}
                    value={d.treatment === 'NONE' ? '' : d.ratePercent}
                    onChange={(e) => setDefault(kind, { ratePercent: Number(e.target.value) })}
                  >
                    {d.treatment === 'NONE' && <option value="">No GST</option>}
                    {(rates ?? settings.allowedRates).map((r) => (
                      <option key={r} value={r}>
                        {r}%
                      </option>
                    ))}
                  </select>
                </div>
              </React.Fragment>
            );
          })}
          {error && (
            <p role="alert" style={{ gridColumn: '1 / -1', margin: 0, color: 'var(--color-danger, #dc2626)', fontSize: 'var(--text-sm)' }}>
              {error}
            </p>
          )}
          {canEdit ? (
            <Button type="submit" isLoading={saving}>
              Save GST settings
            </Button>
          ) : (
            <p style={{ ...hintStyle, gridColumn: '1 / -1', margin: 0 }}>Only an admin can change these.</p>
          )}
        </form>
      </CardBody>
    </Card>
  );
};
