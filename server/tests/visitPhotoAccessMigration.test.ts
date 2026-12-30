import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it } from 'vitest';

const sql = (path: string) => readFileSync(new URL(`../../supabase/${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const OLD = sql('migrations/20261112131000_service_report_media_bucket.sql');
const MIGRATION = sql('migrations/20261231000000_close_direct_visit_photo_access.sql');
const ROLLBACK = sql('rollback/20261231_close_direct_visit_photo_access_rollback.sql');

let pg: PGlite;
const rules = async () =>
  (await pg.query("SELECT policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE tablename = 'objects' ORDER BY policyname")).rows;
const migrate = () => pg.exec(`BEGIN; ${MIGRATION} COMMIT;`);

beforeEach(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE SCHEMA storage; CREATE SCHEMA supabase_migrations;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid';
    CREATE FUNCTION public.get_user_role(uuid) RETURNS text LANGUAGE sql AS 'SELECT NULL::text';
    CREATE TABLE storage.objects (id uuid, bucket_id text);
    CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY);
    INSERT INTO supabase_migrations.schema_migrations VALUES ('20261231000000');
    ${OLD.slice(OLD.indexOf('DROP POLICY IF EXISTS service_report_media_staff_tech_read'))}`);
});
afterEach(() => pg.close());

it('closes both rules; a second run changes nothing; the rollback puts them back exactly', async () => {
  const before = await rules();
  expect(before).toHaveLength(2);
  await migrate();
  await migrate();
  expect(await rules()).toEqual([]);
  await pg.exec(ROLLBACK);
  expect(await rules()).toEqual(before);
  expect((await pg.query('SELECT 1 FROM supabase_migrations.schema_migrations')).rows).toEqual([]);
});

it.each(['anon', 'authenticated', 'public'])('another rule for %s stops it, and nothing is changed', async (role) => {
  await pg.exec(`CREATE POLICY made_by_hand ON storage.objects FOR SELECT TO ${role} USING (true)`);
  await expect(migrate()).rejects.toThrow('made_by_hand');
  await pg.exec('ROLLBACK');
  expect(await rules()).toHaveLength(3);
});
