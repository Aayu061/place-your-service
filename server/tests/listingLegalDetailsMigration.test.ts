import fs from 'fs';
import path from 'path';

// S14 R1 PR 9: the approve function's field list must equal the server's LISTING_APPROVAL_FIELDS (one source of truth).
import { LISTING_APPROVAL_FIELDS } from '../src/services/marketplace/listingFields.js';
const MIGRATION = path.join(__dirname, '..', '..', 'supabase', 'migrations', '20261215000000_listing_legal_details.sql');
const R1_MIGRATION = path.join(__dirname, '..', '..', 'supabase', 'migrations', '20261210000000_marketplace_r1.sql');
const ROLLBACK = path.join(__dirname, '..', '..', 'supabase', 'rollback', '20261215_listing_legal_details_rollback.sql');

const R1_FIELDS = [
  'name', 'category', 'brand', 'modelNumber', 'tonnage', 'starRating', 'price', 'mrp', 'isCustomQuote', 'description',
  'coolingCapacity', 'powerConsumption', 'refrigerant', 'noiseLevel', 'dimensions', 'keyFeatures', 'imageUrl', 'warranty',
  'countryOfOrigin', 'spaceType', 'idealFor',
];
const read = (f: string) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n'); // the checkout may use CRLF
const EXPECTED_FIELDS: string[] = [...LISTING_APPROVAL_FIELDS];
// the 3 new CASE lines, in the same form as R1's (e.g. ideal_for), exactly as the migration must write them
const NEW_CASE_LINES = [
  "    manufacturer_name    = CASE WHEN v_p ? 'manufacturerName'    THEN v_p ->> 'manufacturerName'    ELSE manufacturer_name END",
  "    manufacturer_address = CASE WHEN v_p ? 'manufacturerAddress' THEN v_p ->> 'manufacturerAddress' ELSE manufacturer_address END",
  "    consumer_care        = CASE WHEN v_p ? 'consumerCare'        THEN v_p ->> 'consumerCare'        ELSE consumer_care END",
];
const NEW_CASE_SPAN = `ELSE ideal_for END,\n${NEW_CASE_LINES.join(',\n')}\n  WHERE id = v_rev.product_id;`; // literal, not a regex
const R1_TAIL = 'ELSE ideal_for END\n  WHERE id = v_rev.product_id;';


/** c_fields of every approve_ess_product_revision definition in a file, as parsed JSON. */
function cFields(sql: string): Record<string, string>[] {
  return [...sql.matchAll(/c_fields CONSTANT jsonb := '(\{[\s\S]*?\})';/g)].map((m) => JSON.parse(m[1]));
}
/** The approve function, from CREATE to its closing $function$; */
function approveFn(sql: string): string {
  const m = sql.match(/CREATE OR REPLACE FUNCTION public\.approve_ess_product_revision\([\s\S]*?\n\$function\$;/);
  if (!m) throw new Error('approve_ess_product_revision not found');
  return m[0];
}

describe('listing legal details migration (approve_ess_product_revision fields)', () => {
  const sql = read(MIGRATION);

  it('c_fields has exactly the 24 listing fields (21 R1 + manufacturerName, manufacturerAddress, consumerCare)', () => {
    const all = cFields(sql);
    expect(all).toHaveLength(1);
    expect(Object.keys(all[0]).sort()).toEqual([...EXPECTED_FIELDS].sort());
    expect(Object.keys(all[0])).toHaveLength(24);
    expect(EXPECTED_FIELDS).toEqual(expect.arrayContaining(R1_FIELDS));
    expect(all[0]).toMatchObject({
      manufacturerName: 'manufacturer_name', manufacturerAddress: 'manufacturer_address', consumerCare: 'consumer_care',
    });
  });

  it('every c_fields column is written by an explicit CASE in the UPDATE', () => {
    const fn = approveFn(sql);
    for (const [key, col] of Object.entries(cFields(sql)[0])) {
      if (col === 'key_features') continue; // multi-line CASE, checked by the staging test
      expect(fn, key).toMatch(new RegExp(`\\n\\s+${col}\\s+= CASE WHEN v_p \\? '${key}'`));
    }
  });

  it('adds the three columns with their length checks (200 / 500 / 300)', () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS manufacturer_name text\s+CHECK \(manufacturer_name IS NULL OR length\(manufacturer_name\) <= 200\)/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS manufacturer_address text\s+CHECK \(manufacturer_address IS NULL OR length\(manufacturer_address\) <= 500\)/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS consumer_care text\s+CHECK \(consumer_care IS NULL OR length\(consumer_care\) <= 300\)/);
  });

  it('the function differs from R1 only in the field list, the 3 CASE lines and the field count', () => {
    const r1 = approveFn(read(R1_MIGRATION));
    const pr9 = approveFn(sql);
    const norm = (s: string) => s
      .replace(/c_fields CONSTANT jsonb := '[\s\S]*?';/, 'C_FIELDS')
      .replace(/The 2[14] listing fields/, 'The N listing fields')
      .replace(/\(as PRODUCT_COLUMNS in server\/src\/services\/essAdmin\.service\.ts;|\(as LISTING_COLUMN in server\/src\/services\/marketplace\/listingFields\.ts;/, '(as COLUMN-MAP;')
      .replace(/ELSE ideal_for END,?\n  WHERE id = v_rev\.product_id;/, 'ELSE ideal_for END\n  WHERE id = v_rev.product_id;')
      .replace(NEW_CASE_SPAN, 'ELSE ideal_for END\n  WHERE id = v_rev.product_id;');
    expect(norm(pr9)).toBe(norm(r1));
    // the span between R1's last CASE line and WHERE holds exactly the 3 new CASE lines, each once, nothing else
    expect(pr9).toContain(NEW_CASE_SPAN);
    for (const line of NEW_CASE_LINES) expect(pr9.split(line).length - 1, line).toBe(1);
    expect(pr9).toContain('The 24 listing fields');
  });

  it('re-states EXECUTE for service_role only', () => {
    expect(sql).toContain('REVOKE EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) TO service_role;');
  });

  it('the rollback restores the R1 function verbatim (21 fields) and drops the three columns', () => {
    const rb = read(ROLLBACK);
    expect(approveFn(rb)).toBe(approveFn(read(R1_MIGRATION)));
    expect(Object.keys(cFields(rb)[0])).toEqual(R1_FIELDS);
    for (const col of ['manufacturer_name', 'manufacturer_address', 'consumer_care']) {
      expect(rb).toContain(`ALTER TABLE public.ess_products DROP COLUMN IF EXISTS ${col};`);
    }
    expect(rb).toContain('REVOKE EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;');
    expect(rb).toContain('GRANT EXECUTE ON FUNCTION public.approve_ess_product_revision(uuid, uuid, timestamptz) TO service_role;');
  });
});
