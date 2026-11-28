import React from 'react';
import { fieldStyle, hintStyle, labelStyle, selectStyle } from '@/pages/operations/workspaceShared';
import {
  previewBillGst,
  SUPPLY_LABELS,
  TREATMENT_LABELS,
  type BillGstValue,
  type GstSettings,
  type SupplyType,
  type TaxTreatment,
} from '@/utils/billGst';


const inr = (v: number) => `₹${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * S11c: GST for one bill. Filled in from the settings for the bill type; staff can change it.
 * The figures shown are a preview; the server works out and stores the invoice's real split.
 */
export const BillGstFields: React.FC<{
  idPrefix: string;
  settings: GstSettings;
  value: BillGstValue;
  amount: number;
  onChange: (v: BillGstValue) => void;
}> = ({ idPrefix, settings, value, amount, onChange }) => {
  const preview = previewBillGst(amount, value.treatment, value.ratePercent, value.supplyType === 'INTER' ? 'INTER' : 'INTRA');
  const hasGst = value.treatment !== 'NONE';

  return (
    <>
      <div style={fieldStyle}>
        <label style={labelStyle} htmlFor={`${idPrefix}-gst-treatment`}>
          GST
        </label>
        <select
          id={`${idPrefix}-gst-treatment`}
          className="form-select"
          style={selectStyle}
          value={value.treatment}
          onChange={(e) => {
            const treatment = e.target.value as TaxTreatment;
            const ratePercent = treatment === 'NONE' ? value.ratePercent : value.ratePercent || settings.allowedRates[settings.allowedRates.length - 1];
            onChange({ ...value, treatment, ratePercent });
          }}
        >
          {(Object.keys(TREATMENT_LABELS) as TaxTreatment[]).map((t) => (
            <option key={t} value={t}>
              {TREATMENT_LABELS[t]}
            </option>
          ))}
        </select>
      </div>

      {hasGst && (
        <div style={fieldStyle}>
          <label style={labelStyle} htmlFor={`${idPrefix}-gst-rate`}>
            GST rate
          </label>
          <select
            id={`${idPrefix}-gst-rate`}
            className="form-select"
            style={selectStyle}
            value={value.ratePercent}
            onChange={(e) => onChange({ ...value, ratePercent: Number(e.target.value) })}
          >
            {settings.allowedRates.map((r) => (
              <option key={r} value={r}>
                {r}%
              </option>
            ))}
          </select>
        </div>
      )}

      {hasGst && (
        <div style={fieldStyle}>
          <label style={labelStyle} htmlFor={`${idPrefix}-gst-supply`}>
            Supply
          </label>
          <select
            id={`${idPrefix}-gst-supply`}
            className="form-select"
            style={selectStyle}
            value={value.supplyType}
            onChange={(e) => onChange({ ...value, supplyType: e.target.value as SupplyType | 'AUTO' })}
          >
            <option value="AUTO">From the customer's state</option>
            {(Object.keys(SUPPLY_LABELS) as SupplyType[]).map((s) => (
              <option key={s} value={s}>
                {SUPPLY_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
      )}

      <p style={{ ...hintStyle, gridColumn: '1 / -1', margin: 0 }} aria-live="polite" data-testid={`${idPrefix}-gst-preview`}>
        {!preview
          ? 'Enter the amount to see the GST split.'
          : !hasGst
            ? `Invoice total ${inr(preview.total)}, no GST.`
            : `Taxable value ${inr(preview.taxable)} + ${
                value.supplyType === 'INTER' ? `IGST ${inr(preview.igst)}` : `CGST ${inr(preview.cgst)} + SGST ${inr(preview.sgst)}`
              } = invoice total ${inr(preview.total)}${value.supplyType === 'AUTO' ? ' (CGST + SGST shown; IGST if the customer is in another state)' : ''}. Saved with the bill; part-payments do not change it.`}
      </p>
    </>
  );
};
