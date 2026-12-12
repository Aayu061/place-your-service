import { createHash } from 'node:crypto';
import type { CreateIntakeInput } from '../validators/intake.validator.js';

/**
 * S14 R1 (F5-04): request fingerprint and the outcome of submit_web_intake.
 * The fingerprint covers every customer-entered content field (R9-3a), never what the server adds (consent flags and version,
 * timestamps, spam meta, externalReferenceId, clientRequestId), so a network retry of the same form always matches.
 */

const text = (v: string | null | undefined): string | null => {
  const t = (v ?? '').trim();
  return t === '' ? null : t;
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** SHA-256 hex (64 chars) of a canonical, key-sorted JSON of the covered fields. */
export function requestFingerprint(input: CreateIntakeInput): string {
  const items = (input.items ?? [])
    .map((it) => ({
      type: it.type,
      ref: it.type === 'SERVICE' ? text(it.serviceCode) : it.type === 'AMC' ? text(it.amcPlanCode) : text(it.productId),
      quantity: it.quantity ?? 1,
      notes: text(it.notes),
      ac: { type: it.ac?.type ?? null, tonnage: it.ac?.tonnage ?? null, brand: text(it.ac?.brand) },
    }))
    .map(canonical)
    .sort();
  const body = {
    kind: input.kind,
    phone: String(input.contact.phone).replace(/\D/g, '').slice(-10),
    email: text(input.contact.email)?.toLowerCase() ?? null,
    name: text(input.contact.name),
    address: {
      line: text(input.address?.line),
      area: text(input.address?.area),
      landmark: text(input.address?.landmark),
      city: text(input.address?.city),
      pincode: text(input.address?.pincode),
    },
    ac: {
      type: input.ac?.type ?? null,
      brand: text(input.ac?.brand),
      tonnage: input.ac?.tonnage ?? null,
      inverter: input.ac?.inverter ?? null,
      ageYears: input.ac?.ageYears ?? null,
      units: input.ac?.units ?? null,
    },
    serviceCode: text(input.request?.serviceCode),
    amcPlanCode: text(input.request?.amcPlanCode),
    message: text(input.request?.message),
    preferredDate: input.request?.preferredDate ?? null,
    preferredSlot: input.request?.preferredSlot ?? null,
    items,
  };
  return createHash('sha256').update(canonical(body)).digest('hex');
}

export type ReplayOutcome =
  | { kind: 'NEW'; intakeNumber: string; trackingCode: string; status: string }
  | { kind: 'REPLAY'; intakeNumber: string; trackingCode: string; status: string }
  | { kind: 'MISMATCH' };

/** Reads the jsonb result of submit_web_intake; null when it is not the documented shape (caller answers 500). */
export function parseSubmitOutcome(data: unknown): ReplayOutcome | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.outcome === 'MISMATCH') return { kind: 'MISMATCH' };
  if (d.outcome !== 'NEW' && d.outcome !== 'REPLAY') return null;
  const { intakeNumber, trackingCode, status } = d;
  if (typeof intakeNumber !== 'string' || typeof trackingCode !== 'string' || typeof status !== 'string') return null;
  return { kind: d.outcome, intakeNumber, trackingCode, status };
}
