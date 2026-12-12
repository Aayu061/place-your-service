import fs from 'node:fs';
import path from 'node:path';

/**
 * In-memory stand-in for public.submit_web_intake (supabase/migrations/20261210000000_marketplace_r1.sql).
 * It MIRRORS the SQL: the allowed keys are parsed from the migration (c_intake_keys / c_item_keys), an unknown key raises
 * INVALID_PAYLOAD (P0001), the unique index on client_request_id gives NEW / REPLAY / MISMATCH, the rows are stored all or
 * nothing (a failing line removes the enquiry and its receipt outbox row), and a duplicate external_reference_id is a 23505.
 */
type Row = Record<string, any>;
export type FakeDb = Record<string, any>;

const MIGRATION = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'supabase', 'migrations', '20261210000000_marketplace_r1.sql'),
  'utf8',
);
function keysOf(name: string): string[] {
  const m = MIGRATION.match(new RegExp(`${name} CONSTANT text\\[\\] := ARRAY\\[([\\s\\S]*?)\\];`));
  return [...(m as RegExpMatchArray)[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
}
export const INTAKE_KEYS = keysOf('c_intake_keys');
export const ITEM_KEYS = keysOf('c_item_keys');

const err = (code: string, message: string) => ({ data: null, error: { code, message } });

export function submitWebIntake(db: FakeDb, args: { p_intake: Row; p_items: Row[] | null; p_client_request_id: string | null; p_fingerprint: string | null }) {
  const { p_intake: intake, p_items: items, p_client_request_id: crid, p_fingerprint: fp } = args;
  if (!intake || typeof intake !== 'object' || Array.isArray(intake)) return err('P0001', 'INVALID_PAYLOAD: the enquiry must be a JSON object');
  const badIntake = Object.keys(intake).filter((k) => !INTAKE_KEYS.includes(k));
  if (badIntake.length) return err('P0001', `INVALID_PAYLOAD: not an enquiry field: ${badIntake.join(', ')}`);
  if (items !== null && items !== undefined && !Array.isArray(items)) return err('P0001', 'INVALID_PAYLOAD: the lines must be a JSON array');
  const badItem = [...new Set((items ?? []).flatMap((i) => Object.keys(i)).filter((k) => !ITEM_KEYS.includes(k)))];
  if (badItem.length) return err('P0001', `INVALID_PAYLOAD: not an enquiry line field: ${badItem.join(', ')}`);

  const intakes: Row[] = (db.web_intakes ??= []);
  const lines: Row[] = (db.web_intake_items ??= []);
  const outbox: Row[] = (db.outbound_events ??= []);

  if (crid) {
    const existing = intakes.find((r) => r.client_request_id === crid);
    if (existing) {
      return existing.request_fingerprint === fp
        ? { data: { outcome: 'REPLAY', intakeNumber: existing.intake_number, trackingCode: existing.tracking_code, status: existing.status }, error: null }
        : { data: { outcome: 'MISMATCH' }, error: null };
    }
  }
  if (
    intake.external_reference_id &&
    intakes.some((r) => r.source_channel === intake.source_channel && r.external_reference_id === intake.external_reference_id)
  ) {
    return err('23505', 'duplicate key value violates unique constraint');
  }
  if (db.__failItems && (items ?? []).length > 0) return err('23514', 'boom'); // a line the table refuses: nothing is kept

  const n = ((db.__seq as number | undefined) ?? 0) + 1;
  db.__seq = n;
  const row: Row = {
    id: `intake-${n}`,
    tracking_code: `ESS-AAAA-${String(n).padStart(4, '2')}`,
    created_at: new Date().toISOString(),
    ...intake,
    client_request_id: crid ?? null,
    request_fingerprint: fp ?? null,
  };
  intakes.push(row);
  outbox.push({ id: `outbox-${n}`, event_type: 'WEB_INTAKE_RECEIVED', aggregate_id: row.id });
  for (const l of items ?? []) lines.push({ id: `web_intake_items-${++(db.__seq as number)}`, intake_id: row.id, line_status: 'PENDING', ...l });
  return { data: { outcome: 'NEW', intakeNumber: row.intake_number, trackingCode: row.tracking_code, status: row.status }, error: null };
}
