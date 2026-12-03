import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import * as supabaseLib from '../src/lib/supabase.js';
import { env } from '../src/config/env.js';

const app = createApp();

/** Signed-in person with the given staff row; returns the list of tables the request touched. */
function signedIn(role: 'ADMIN' | 'STAFF', isActive = true, tokenOk = true) {
  const tables: string[] = [];
  const not = vi.fn().mockReturnThis();
  const one = (data: unknown) => ({
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data, error: null }),
  });
  const from = vi.fn((table: string) => {
    tables.push(table);
    if (table === 'profiles') return one({ id: 'u1', full_name: 'Person', email: 'p@pys.test' });
    if (table === 'staff') return one({ id: 's1', role, is_active: isActive });
    return {
      select: vi.fn().mockReturnThis(),
      not,
      order: vi.fn().mockResolvedValue({ data: [{ id: 'p1', is_published: false }], error: null }),
    };
  });
  const getUser = vi.fn().mockResolvedValue(
    tokenOk ? { data: { user: { id: 'u1' } }, error: null } : { data: { user: null }, error: { message: 'bad token' } },
  );
  vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue({ from, auth: { getUser } } as any);
  return { tables, not };
}

const list = () => request(app).get('/api/v1/ess-products');
const bearer = { Authorization: 'Bearer token' };

describe('old storefront routes', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('F0-01 product list without sign-in → 401, database untouched', async () => {
    const { tables } = signedIn('ADMIN');
    expect((await list()).status).toBe(401);
    expect(tables).toEqual([]);
  });

  it.each(['ADMIN', 'STAFF'] as const)('F0-02 product list as %s → 200, blocked categories excluded', async (role) => {
    const { not } = signedIn(role);
    const res = await list().set(bearer);
    expect(res.status).toBe(200);
    expect(res.body.products).toHaveLength(1);
    expect(not).toHaveBeenCalledWith('category', 'in', '(refurbished,used_ac,used,spare_parts,spare_part)');
  });

  it('F0-02 deactivated staff → 403', async () => {
    const { tables } = signedIn('STAFF', false);
    expect((await list().set(bearer)).status).toBe(403);
    expect(tables).not.toContain('ess_products');
  });

  it('F0-03 a token that is not a staff sign-in (technician) → 401', async () => {
    const { tables } = signedIn('STAFF', true, false);
    expect((await list().set(bearer)).status).toBe(401);
    expect(tables).not.toContain('ess_products');
  });

  it('F0-03 the integration key → 403', async () => {
    const { tables } = signedIn('ADMIN');
    expect((await list().set('X-API-Key', env.M2M_API_KEY!)).status).toBe(403);
    expect(tables).not.toContain('ess_products');
  });

  it('F0-04 POST /ess-products no longer exists', async () => {
    const { tables } = signedIn('ADMIN');
    const res = await request(app).post('/api/v1/ess-products').set(bearer).send({ name: 'X', price: 1 });
    expect(res.status).toBe(404);
    expect(tables).not.toContain('ess_products');
  });

  it('F0-13 POST /contact-enquiries no longer exists', async () => {
    const { tables } = signedIn('ADMIN');
    const res = await request(app).post('/api/v1/contact-enquiries').send({ name: 'X', phone: '9876543210' });
    expect(res.status).toBe(404);
    expect(tables).not.toContain('contact_enquiries');
  });
});
