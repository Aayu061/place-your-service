import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';

// @ts-expect-error React 19 act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

import { ExtremeSalesManagementWorkspace } from '@/pages/integrations/ExtremeSalesManagementWorkspace';
import { ToastProvider } from '@/components/ui/Toast';
import { apiClient } from '@/services/api/client';

let container: HTMLDivElement;
let root: Root;

const flush = () => act(async () => { await Promise.resolve(); });

const renderWorkspace = async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ToastProvider>
        <ExtremeSalesManagementWorkspace onNavigate={vi.fn()} />
      </ToastProvider>
    );
  });
  await flush();
};

describe('ESS product tab is view-only', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    document.body.innerHTML = '';
  });

  it('F0-05 product tab lists products and offers no editing', async () => {
    vi.spyOn(apiClient, 'get').mockImplementation(async (url: string) =>
      (url.startsWith('/ess-products')
        ? { products: [{ id: 'p1', name: 'Test Split AC', category: 'new_ac', price: 100, stock: 1, in_stock: true }] }
        : { requests: [] }) as never,
    );
    const post = vi.spyOn(apiClient, 'post');
    await renderWorkspace();
    const buttons = () => [...document.querySelectorAll('button')];
    await act(async () => buttons().find((b) => b.textContent?.includes('Product Catalog'))!.click());

    expect(document.body.textContent).toContain('Test Split AC');
    expect(buttons().some((b) => /^(Add Product|Edit)$/.test(b.textContent?.trim() ?? ''))).toBe(false);
    expect(document.body.textContent).not.toContain('Save to Storefront');
    const link = document.querySelector<HTMLAnchorElement>('a[data-testid="ess-products-admin-link"]')!;
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe('https://extreme-sales-services.vercel.app/admin/products');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(post).not.toHaveBeenCalled();
  });
});
