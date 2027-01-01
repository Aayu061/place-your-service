import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Both faults were hidden because each screen built its own address instead of using the shared one.
describe('addresses used by the admin screens', () => {
  it('downloads the backup through the signed-in client', () => {
    const source = readFileSync('src/pages/operations/SettingsWorkspacePanel.tsx', 'utf8');
    expect(source).toContain("apiClient.download('/admin/database/backup'");
    expect(source).not.toContain('pys_auth_token');
  });

  it('opens the live shop, not the closed onrender address', () => {
    const source = readFileSync('src/pages/integrations/ExtremeSalesManagementWorkspace.tsx', 'utf8');
    expect(source).not.toContain('onrender.com');
    expect(source).toContain("config.essAdminUrl.replace(/\\/admin$/, '')");
  });
});
