import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as supabaseLib from '../src/lib/supabase.js';
import { env } from '../src/config/env.js';
import { CircuitBreaker, CircuitOpenError } from '../src/utils/circuitBreaker.js';
import { emailBreaker, EmailDeliveryError, gmailTransport, resendTransport } from '../src/services/email/emailTransport.service.js';
import { emailOutboxService } from '../src/services/email/emailOutbox.service.js';
import { reportEmailService } from '../src/services/reportEmail.service.js';

const down = () => Promise.reject(new Error('down'));

describe('CircuitBreaker', () => {
  let time = 0;
  const make = (isFailure?: (e: unknown) => boolean) => new CircuitBreaker({ name: 'Test', failures: 5, openMs: 1000, now: () => time, isFailure });
  const fail = async (b: CircuitBreaker, n: number) => {
    for (let i = 0; i < n; i++) await b.run(down).catch(() => {});
  };

  it('5 failures in a row open it; the 6th call throws CircuitOpenError without calling fn', async () => {
    const b = make();
    await fail(b, 4);
    expect(b.state).toBe('CLOSED');
    await fail(b, 1);
    expect(b.state).toBe('OPEN');
    const fn = vi.fn();
    await expect(b.run(fn)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fn).not.toHaveBeenCalled();
  });

  it('a success resets the count', async () => {
    const b = make();
    await fail(b, 4);
    await b.run(async () => 'ok');
    await fail(b, 4);
    expect(b.state).toBe('CLOSED');
  });

  it('an error that is not a failure of the service never counts', async () => {
    const b = make(() => false);
    await fail(b, 20);
    expect(b.state).toBe('CLOSED');
  });

  it('after openMs exactly one trial call runs; success closes', async () => {
    const b = make();
    await fail(b, 5);
    time += 1000;
    expect(b.state).toBe('HALF_OPEN');
    let finish!: () => void;
    const trial = b.run(() => new Promise<void>((r) => { finish = r; }));
    await expect(b.run(async () => 1)).rejects.toBeInstanceOf(CircuitOpenError);
    finish();
    await trial;
    expect(b.state).toBe('CLOSED');
  });

  it('a failed trial opens it again for the whole time', async () => {
    const b = make();
    await fail(b, 5);
    time += 1000;
    await fail(b, 1);
    expect(b.state).toBe('OPEN');
    time += 999;
    expect(b.state).toBe('OPEN');
    time += 1;
    expect(b.state).toBe('HALF_OPEN');
  });
});

describe('email sending behind the breaker', () => {
  const sendMail = vi.fn();
  const updates: Array<{ table: string; values: Record<string, unknown>; where: unknown[][] }> = [];
  const rpc = vi.fn();
  let inserted: Record<string, unknown> | null = null;
  const mail = { to: 'a@example.test', subject: 's', html: 'h', text: 't' };
  const row = (id: string) => ({ id, recipient_email: 'a@example.test', subject: 's', html_body: 'h', text_body: 't', attempt_count: 3, tags: [], idempotency_key: null, service_report_id: 'r' });
  const queued = { entityType: 'TEST_EMAIL' as const, templateKey: 't', recipientEmail: 'a@example.test', subject: 's', html: 'h', text: 't' };

  beforeEach(() => {
    vi.restoreAllMocks();
    emailBreaker.reset();
    updates.length = 0;
    inserted = null;
    sendMail.mockReset();
    rpc.mockReset().mockResolvedValue({ data: null, error: null });
    Object.assign(env, { EMAIL_TRANSPORT: 'gmail', GMAIL_USER: 'x@example.test', GMAIL_APP_PASSWORD: 'abcdefghijklmnop', EMAIL_ALLOWED_RECIPIENTS: undefined });
    Object.assign(gmailTransport, { transporter: null, cachedFor: null });
    vi.spyOn(gmailTransport, 'createTransporter').mockReturnValue({ sendMail } as never);
    vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue({
      rpc,
      from: (table: string) => ({
        insert: (v: Record<string, unknown>) => {
          inserted = v;
          return { select: () => ({ single: async () => ({ data: { ...v, id: 'new' }, error: null }) }) };
        },
        update: (values: Record<string, unknown>) => {
          const entry = { table, values, where: [] as unknown[][] };
          updates.push(entry);
          const q = { eq: (...a: unknown[]) => { entry.where.push(a); return q; }, then: (r: (v: unknown) => void) => r({ error: null }) };
          return q;
        },
      }),
    } as never);
  });

  const openIt = async () => {
    sendMail.mockRejectedValue(Object.assign(new Error('no route'), { code: 'ETIMEDOUT' }));
    for (let i = 0; i < 5; i++) await resendTransport.send(mail).catch(() => {});
    expect(emailBreaker.state).toBe('OPEN');
    sendMail.mockClear();
  };

  it('a refused address or a wrong password never opens it', async () => {
    for (const refusal of [{ responseCode: 550 }, { code: 'EAUTH' }]) {
      sendMail.mockRejectedValue(Object.assign(new Error('refused'), refusal));
      for (let i = 0; i < 8; i++) await expect(resendTransport.send(mail)).rejects.toBeInstanceOf(EmailDeliveryError);
    }
    expect(emailBreaker.state).toBe('CLOSED');
  });

  it('while it is open the workers claim nothing', async () => {
    await openIt();
    expect(await emailOutboxService.processPending()).toEqual({ processed: 0, sent: 0, failed: 0 });
    expect(await reportEmailService.processPending()).toEqual({ processed: 0, sent: 0, failed: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('it opens halfway through a batch: the untried emails are PENDING again with their attempt given back', async () => {
    sendMail.mockRejectedValue(Object.assign(new Error('no route'), { code: 'ETIMEDOUT' }));
    rpc.mockImplementation(async (name: string) => ({ data: name.startsWith('claim') ? ['1', '2', '3', '4', '5', '6', '7'].map(row) : null, error: null }));

    await emailOutboxService.processPending();
    expect(sendMail).toHaveBeenCalledTimes(5);
    expect(rpc.mock.calls.filter(([n]) => n === 'complete_email_delivery')).toHaveLength(5);
    expect(updates.map((u) => [u.table, u.values.status, u.values.attempt_count, u.where])).toEqual(
      ['6', '7'].map((id) => ['email_deliveries', 'PENDING', 2, [['id', id], ['status', 'SENDING']]])
    );

    emailBreaker.reset();
    updates.length = 0;
    await reportEmailService.processPending();
    expect(updates.map((u) => [u.table, u.values.status, u.values.attempt_count])).toEqual(
      ['6', '7'].map(() => ['service_report_email_deliveries', 'PENDING', 2])
    );
  });

  it('a new email while it is open is queued, not lost, and the caller is not told it was sent', async () => {
    await openIt();
    const { delivery } = await emailOutboxService.enqueueAndSend(queued);
    expect(sendMail).not.toHaveBeenCalled();
    expect(inserted).toMatchObject({ status: 'SENDING' });
    expect(updates[0].values).toMatchObject({ status: 'PENDING', attempt_count: 0 });
    expect(rpc).not.toHaveBeenCalled();
    expect(delivery.status).toBe('FAILED');
    expect(delivery.last_error).toMatch(/queued and is sent automatically/);
  });

  it('a sign-in code while it is open fails at once: its stored copy must never be sent later', async () => {
    await openIt();
    await expect(emailOutboxService.enqueueAndSend({ ...queued, entityType: 'PORTAL_OTP', storedCopy: { html: 'x', text: 'x' } })).rejects.toThrow(/not answering/);
    expect(updates).toHaveLength(0);
    expect(rpc).toHaveBeenCalledWith('complete_email_delivery', expect.objectContaining({ p_succeeded: false, p_retryable: false }));
  });
});
