import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import * as supabaseLib from '../src/lib/supabase.js';
import { env } from '../src/config/env.js';

describe('Extreme Sales & Services (ESS) Integration Suite', () => {
  const app = createApp();
  const m2mKey = env.M2M_API_KEY!;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('1. CORS Whitelist Configuration', () => {
    it('allows requests from Extreme Sales & Services storefront origin', async () => {
      const res = await request(app)
        .options('/api/v1/health')
        .set('Origin', 'https://extreme-sales-services.vercel.app')
        .set('Access-Control-Request-Method', 'GET');

      expect(res.headers['access-control-allow-origin']).toBe('https://extreme-sales-services.vercel.app');
    });

    it('blocks unapproved external origins', async () => {
      const res = await request(app)
        .get('/api/v1/health')
        .set('Origin', 'https://malicious-site.example.com');

      expect(res.status).toBe(500); // Express CORS middleware throws error
    });
  });

  describe('2. Machine-to-Machine (M2M) Authentication', () => {
    const customersListMock = () => ({
      from: vi.fn((_table: string) => ({
        select: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockResolvedValue({ data: [], error: null, count: 0 }),
      })),
    });

    it('authenticates M2M calls using X-API-Key header on an allowed endpoint (customer search)', async () => {
      const mockSupabase: any = customersListMock();
      vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue(mockSupabase);

      const res = await request(app)
        .get('/api/v1/customers?search=9876543210')
        .set('X-API-Key', m2mKey);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockSupabase.from).toHaveBeenCalledWith('customers');
    });

    it('authenticates M2M calls using Authorization: Bearer <M2M_KEY> on an allowed endpoint', async () => {
      const mockSupabase: any = customersListMock();
      vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue(mockSupabase);

      const res = await request(app)
        .get('/api/v1/customers')
        .set('Authorization', `Bearer ${m2mKey}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('refuses the M2M key on endpoints outside its allow-list (403), e.g. listing all service requests or staff', async () => {
      const mockSupabase: any = customersListMock();
      vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue(mockSupabase);

      for (const path of ['/api/v1/service-requests', '/api/v1/staff', '/api/v1/admin/database/backup', '/api/v1/contact-enquiries']) {
        const res = await request(app).get(path).set('X-API-Key', m2mKey);
        expect(res.status).toBe(403);
        expect(res.body.success).toBe(false);
      }
      expect(mockSupabase.from).not.toHaveBeenCalled();
    });

    it('rejects calls with an invalid API key and no JWT', async () => {
      const res = await request(app)
        .get('/api/v1/service-requests')
        .set('X-API-Key', 'invalid-key-999');

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });
  });

  describe('3. Source Channel & External Reference Handling', () => {
    it('persists sourceChannel EXTREME_SALES_SERVICES and externalReferenceId on service request creation', async () => {
      const customerId = '11111111-1111-1111-1111-111111111111';
      const siteId = '22222222-2222-2222-2222-222222222222';
      const mockCustomer = { id: customerId, name: 'John Doe', is_active: true };
      const mockSite = { id: siteId, customer_id: customerId, site_name: 'Main Flat', is_active: true };
      const mockInserted = {
        id: 'sr-uuid-1',
        request_number: 'SR-2026-999999',
        customer_id: customerId,
        site_id: siteId,
        asset_id: null,
        request_type: 'BREAKDOWN',
        priority: 'HIGH',
        description: 'AC blowing warm air in living room',
        status: 'REQUESTED',
        source_channel: 'EXTREME_SALES_SERVICES',
        external_reference_id: 'SR-202611-9482',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      const mockSupabase: any = {
        from: vi.fn((table: string) => {
          if (table === 'customers') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({ data: mockCustomer, error: null }),
            };
          }
          if (table === 'customer_sites') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({ data: mockSite, error: null }),
            };
          }
          if (table === 'service_requests') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              insert: vi.fn().mockReturnThis(),
              single: vi.fn().mockResolvedValue({ data: mockInserted, error: null }),
            };
          }
          return {
            select: vi.fn().mockReturnThis(),
            insert: vi.fn().mockResolvedValue({ data: null, error: null }),
          };
        }),
      };
      vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue(mockSupabase);

      const res = await request(app)
        .post('/api/v1/service-requests')
        .set('X-API-Key', m2mKey)
        .send({
          customerId,
          siteId,
          requestType: 'BREAKDOWN',
          priority: 'HIGH',
          description: 'AC blowing warm air in living room',
          sourceChannel: 'EXTREME_SALES_SERVICES',
          externalReferenceId: 'SR-202611-9482',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.request.sourceChannel).toBe('EXTREME_SALES_SERVICES');
      expect(res.body.data.request.externalReferenceId).toBe('SR-202611-9482');
    });
  });
});
