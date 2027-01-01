import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/**/*.{test,spec}.ts'],
    // server/.env on a developer's PC may hold live keys, and dotenv never replaces a value that is already set. So the
    // tests get their own values first: nothing they do can reach the live or staging database, or send an email.
    env: {
      NODE_ENV: 'test',
      SUPABASE_URL: 'https://test-placeholder.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'mock-test-service-role-key-12345',
      STAGING_DATABASE_URL: '',
      LIVE_DATABASE_URL: '',
      DATABASE_URL: '',
      CORS_ORIGIN: '',
      M2M_API_KEY: '',
      RESEND_API_KEY: '',
      RESEND_FROM_EMAIL: '',
      GMAIL_USER: '',
      GMAIL_APP_PASSWORD: '',
      EMAIL_TRANSPORT: '',
      ESS_WEBHOOK_URL: '',
      ESS_WEBHOOK_SECRET: '',
      ESS_REVALIDATE_URL: '',
      INTEGRATION_SECRET_KEY: '',
      TECH_JWT_SECRET: '',
    },
  },
});
