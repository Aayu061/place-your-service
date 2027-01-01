import { describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';

describe('tests never use the keys in server/.env', () => {
  it('the database address is a stand-in, and no email or website key is set', () => {
    expect(env.SUPABASE_URL).toBe('https://test-placeholder.supabase.co');
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toContain('mock-test');
    expect([env.RESEND_API_KEY, env.GMAIL_APP_PASSWORD, env.ESS_REVALIDATE_URL]).toEqual([undefined, undefined, undefined]);
    expect([process.env.LIVE_DATABASE_URL, process.env.STAGING_DATABASE_URL]).toEqual(['', '']);
  });
});
