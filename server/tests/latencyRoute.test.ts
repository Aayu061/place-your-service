import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import * as supabaseLib from '../src/lib/supabase.js';

/** Signs in as a staff member with this role (the real auth and role checks run). */
function signInAs(role: 'ADMIN' | 'STAFF') {
  const rows: Record<string, unknown> = {
    profiles: { id: 'p1', full_name: 'Test', email: 'test@pys.internal', is_active: true },
    staff: { id: 's1', profile_id: 'p1', role, is_active: true, status: 'ACTIVE' },
  };
  const from = (table: string) => {
    const answer = { data: rows[table] ?? null, error: null };
    const q: Record<string, unknown> = { then: (r: (v: unknown) => void) => r(answer) };
    for (const m of ['select', 'eq', 'limit', 'order']) q[m] = () => q;
    q.single = q.maybeSingle = async () => answer;
    return q;
  };
  vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue({
    from,
    auth: { getUser: async () => ({ data: { user: { id: 'p1', email: 'test@pys.internal' } }, error: null }) },
  } as never);
}

describe('GET /api/v1/admin/telemetry/latency', () => {
  beforeEach(() => vi.restoreAllMocks());
  const get = () => request(app).get('/api/v1/admin/telemetry/latency').set('Authorization', 'Bearer t');

  it('not signed in -> 401, STAFF -> 403, ADMIN -> 200', async () => {
    expect((await request(app).get('/api/v1/admin/telemetry/latency')).status).toBe(401);
    signInAs('STAFF');
    expect((await get()).status).toBe(403);
    signInAs('ADMIN');
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ windowMinutes: 15, routes: expect.any(Array) });
  });
});
