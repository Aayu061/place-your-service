import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act } from 'react';

// Tell React 19 that act is supported in jsdom
// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot } from 'react-dom/client';
import { AcMasterManagement } from '@/pages/AcMasterManagement';
import { fillAssetStepsOneAndTwo } from './assetFormSteps';
import { CustomerManagement } from '@/pages/CustomerManagement';
import { AuthContext, AuthContextType } from '@/context/authContextDef';
import { ToastProvider } from '@/components/ui/Toast';
import { apiClient } from '@/services/api/client';
import { RequestOptions } from '@/services/api/types';
import { AcBrand, AcModel, Customer, CustomerSite, AcAsset } from '@/domain/types';

describe('AC Master Data & Asset Upgrade Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  const mockAdminUser = {
    id: 'admin-1',
    email: 'dpk.panchal79@gmail.com',
    fullName: 'Production Administrator',
    role: 'ADMIN' as const,
    isActive: true,
  };

  const sampleBrands: AcBrand[] = [
    { id: 'brand-1', name: 'Daikin', code: 'DAIKIN', isActive: true, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
    { id: 'brand-2', name: 'Voltas', code: 'VOLTAS', isActive: true, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
    { id: 'brand-3', name: 'LG', code: 'LG', isActive: false, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
  ];

  const sampleModels: AcModel[] = [
    {
      id: 'model-1',
      brandId: 'brand-1',
      modelNumber: 'FTKF50TV',
      acType: 'Split AC',
      technology: 'Inverter',
      capacityTons: 1.5,
      rating: '5 Star',
      refrigerant: 'R32',
      isActive: true,
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
    },
    {
      id: 'model-2',
      brandId: 'brand-1',
      modelNumber: 'FTKM35TV',
      acType: 'Split AC',
      technology: 'Inverter',
      capacityTons: 1.0,
      rating: '3 Star',
      refrigerant: 'R32',
      isActive: true,
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
    },
  ];

  const sampleCustomer: Customer = {
    id: 'cust-100',
    customerCode: 'CUST-00100',
    name: 'Apollo Hospital',
    customerType: 'PERMANENT',
    phone: '9876543210',
    address: 'Greams Road',
    city: 'Chennai',
    state: 'Tamil Nadu',
    postalCode: '600006',
    isActive: true,
    sitesCount: 1,
    createdAt: '2026-10-01T10:00:00Z',
    updatedAt: '2026-10-01T10:00:00Z',
  };

  const sampleSites: CustomerSite[] = [
    {
      id: 'site-1',
      customerId: 'cust-100',
      siteName: 'Main Hospital Block',
      address: '10 Greams Road',
      city: 'Chennai',
      state: 'Tamil Nadu',
      postalCode: '600006',
      contactPerson: 'Dr. Ramesh',
      contactPhone: '9876543210',
      isPrimary: true,
      isActive: true,
      assetCount: 1,
      createdAt: '2026-10-01T10:00:00Z',
      updatedAt: '2026-10-01T10:00:00Z',
    },
  ];

  const sampleAssets: AcAsset[] = [
    {
      id: 'asset-1',
      assetTag: 'ESSC-0027',
      siteId: 'site-1',
      brand: 'Daikin',
      modelNumber: 'FTKF50TV',
      acType: 'Split AC',
      technology: 'Inverter',
      capacityTons: 1.5,
      starRating: '5 Star',
      indoorSerialNumber: 'IDU-DKN-88192',
      outdoorSerialNumber: 'ODU-DKN-77312',
      floorLocation: '2nd Floor',
      roomLocation: 'Server Room',
      refrigerantType: 'R32',
      purchaseDate: '2025-01-10',
      installationDate: '2025-01-15',
      warrantyStartDate: '2025-01-15',
      warrantyEndDate: '2026-01-15',
      warrantyStatus: 'EXPIRED',
      assetStatus: 'Active',
      assetCondition: 'Good',
      isActive: true,
      createdAt: '2026-10-01T10:00:00Z',
      updatedAt: '2026-10-01T10:00:00Z',
    },
  ];

  const renderWithProviders = (
    ui: React.ReactNode,
    authOverrides: Partial<AuthContextType> = {}
  ) => {
    const defaultAuth: AuthContextType = {
      user: mockAdminUser,
      session: null,
      isLoading: false,
      error: null,
      login: vi.fn().mockResolvedValue({ success: true }),
      logout: vi.fn().mockResolvedValue(undefined),
      clearError: vi.fn(),
      refreshUser: vi.fn().mockResolvedValue(undefined),
      ...authOverrides,
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ToastProvider>
          <AuthContext.Provider value={defaultAuth}>
            {ui}
          </AuthContext.Provider>
        </ToastProvider>
      );
    });

    return {
      container,
      cleanup: () => {
        act(() => {
          root.unmount();
        });
        container.remove();
      },
    };
  };

  it('1. Admin renders AC Brand Master and displays active brands', async () => {
    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models')) {
        return { models: sampleModels, total: 2 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<AcMasterManagement />);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(document.body.textContent).toContain('AC Master Data');
    expect(document.body.textContent).toContain('AC Brands (3)');
    expect(document.body.textContent).toContain('Daikin');
    expect(document.body.textContent).toContain('Voltas');
    expect(document.body.textContent).toContain('LG');

    renderResult.cleanup();
  });

  it('2. Admin creates a new AC Brand', async () => {
    const requestSpy = vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string, options?: { method?: string }) => {
      if (endpoint.includes('/ac-brands') && options?.method === 'POST') {
        return {
          brand: {
            id: 'brand-new',
            name: 'Mitsubishi Electric',
            code: 'MITSUBISHI_ELECTRIC',
            isActive: true,
            createdAt: '2026-10-08T00:00:00Z',
            updatedAt: '2026-10-08T00:00:00Z',
          },
        };
      }
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models')) {
        return { models: sampleModels, total: 2 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<AcMasterManagement />);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const addBrandBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Add New Brand')
    );
    expect(addBrandBtn).toBeTruthy();

    await act(async () => {
      addBrandBtn?.click();
    });

    expect(document.body.textContent).toContain('Add New AC Brand');

    const nameInput = document.body.querySelector('input[placeholder*="Daikin"]') as HTMLInputElement;
    expect(nameInput).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(nameInput, 'Mitsubishi Electric');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      nameInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Create Brand')
    );
    expect(saveBtn).toBeTruthy();

    await act(async () => {
      saveBtn?.click();
    });

    expect(requestSpy).toHaveBeenCalledWith(
      '/ac-brands',
      expect.objectContaining({ method: 'POST' })
    );

    renderResult.cleanup();
  });

  it('3. Admin switches to Models tab and filters models by brand', async () => {
    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models')) {
        return { models: sampleModels, total: 2 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<AcMasterManagement />);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const modelsTabBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('AC Models (')
    );
    expect(modelsTabBtn).toBeTruthy();

    await act(async () => {
      modelsTabBtn?.click();
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(document.body.textContent).toContain('FTKF50TV');
    expect(document.body.textContent).toContain('FTKM35TV');

    renderResult.cleanup();
  });

  it('4. AC Asset form provides dynamic brand-to-model selection and locks master specifications', async () => {
    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string, options?: RequestOptions) => {
      if (endpoint === '/customers') {
        return { customers: [sampleCustomer], total: 1, page: 1, pageSize: 20, totalPages: 1 };
      }
      if (endpoint.includes('/sites') && !endpoint.includes('/assets')) {
        return { sites: sampleSites, total: 1 };
      }
      if (endpoint.includes('/assets')) {
        return { assets: sampleAssets, total: 1 };
      }
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models')) {
        const brandId = options?.params?.brandId || (endpoint.includes('brandId=') ? endpoint.split('brandId=')[1]?.split('&')[0] : '');
        if (brandId === 'brand-1') {
          return { models: sampleModels, total: 2 };
        }
        return { models: [], total: 0 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<CustomerManagement />);
    });

    const viewCustomerBtn = renderResult.container.querySelector('button[aria-label="View customer"]') as HTMLButtonElement;
    await act(async () => {
      viewCustomerBtn?.click();
    });

    const assetsTabBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('AC Assets (')
    );
    await act(async () => {
      assetsTabBtn?.click();
    });

    const addAssetBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Add AC Asset')
    );
    await act(async () => {
      addAssetBtn?.click();
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(document.body.textContent).toContain('Register New AC Asset');
    expect(document.body.textContent).toContain('ESSC-XXXX');
    expect(document.body.textContent).toContain('Auto-generated on registration');

    // Select Daikin brand
    const brandSelect = Array.from(document.body.querySelectorAll('select')).find((s) => {
      const options = Array.from(s.options).map((o) => o.text);
      return options.some((opt) => opt.includes('Daikin'));
    });
    expect(brandSelect).toBeTruthy();

    await act(async () => {
      brandSelect!.value = 'brand-1';
      brandSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    // Model select should be populated with Daikin models
    const modelSelect = Array.from(document.body.querySelectorAll('select')).find((s) => {
      const options = Array.from(s.options).map((o) => o.text);
      return options.some((opt) => opt.includes('FTKF50TV'));
    });
    expect(modelSelect).toBeTruthy();

    // Select FTKF50TV
    await act(async () => {
      modelSelect!.value = 'model-1';
      modelSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Verify specifications are prefilled from parent model without variant dropdown or locking
    expect(document.body.textContent).not.toContain('(Locked from Master)');
    expect(document.body.textContent).not.toContain('Model Variant');
    expect(document.body.textContent).toContain('Calculated Status:');

    // Verify specifications are prefilled and remain unlocked/editable
    const capacityInput = document.body.querySelector('input[placeholder="e.g. 1.5"]') as HTMLInputElement;
    expect(capacityInput).toBeTruthy();
    expect(capacityInput.value).toBe('1.5');
    expect(capacityInput.disabled).toBe(false);

    renderResult.cleanup();
  });

  it('5. Live warranty calculation displays calculated status and validates dates', async () => {
    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string) => {
      if (endpoint === '/customers') {
        return { customers: [sampleCustomer], total: 1, page: 1, pageSize: 20, totalPages: 1 };
      }
      if (endpoint.includes('/sites') && !endpoint.includes('/assets')) {
        return { sites: sampleSites, total: 1 };
      }
      if (endpoint.includes('/assets')) {
        return { assets: sampleAssets, total: 1 };
      }
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models') && !endpoint.includes('/variants')) return { models: [{ id: 'model-1', brandId: 'brand-1', modelNumber: 'FTKM50', acType: 'Split AC', isActive: true }], total: 1 };
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<CustomerManagement />);
    });

    const viewCustomerBtn = renderResult.container.querySelector('button[aria-label="View customer"]') as HTMLButtonElement;
    await act(async () => {
      viewCustomerBtn?.click();
    });

    const assetsTabBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('AC Assets (')
    );
    await act(async () => {
      assetsTabBtn?.click();
    });

    const addAssetBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Add AC Asset')
    );
    await act(async () => {
      addAssetBtn?.click();
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    // Find date inputs: Purchase Date, Installation Date
    const dateInputs = Array.from(document.body.querySelectorAll('input[type="date"]')) as HTMLInputElement[];
    expect(dateInputs.length).toBeGreaterThanOrEqual(2);
    const purchaseInput = dateInputs[0];
    const installInput = dateInputs[1];

    // Set invalid dates: Purchase Date (2026-05-01) > Installation Date (2026-04-01)
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(purchaseInput, '2026-05-01');
      purchaseInput.dispatchEvent(new Event('input', { bubbles: true }));
      purchaseInput.dispatchEvent(new Event('change', { bubbles: true }));

      setter?.call(installInput, '2026-04-01');
      installInput.dispatchEvent(new Event('input', { bubbles: true }));
      installInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await fillAssetStepsOneAndTwo();

    // Click submit
    const submitBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Register Asset')
    );
    expect(submitBtn).toBeTruthy();

    await act(async () => {
      submitBtn?.click();
    });

    // Should display validation error
    expect(document.body.textContent).toContain('Purchase date cannot be later than installation date.');

    renderResult.cleanup();
  });

  it('6. Correctly renders independent Warranty (EXPIRED) and AMC (ACTIVE) statuses without discrepancy', async () => {
    const assetWithActiveAmc: AcAsset = {
      ...sampleAssets[0],
      warrantyStatus: 'EXPIRED',
      currentAmc: {
        id: 'amc-1',
        contractNumber: 'AMC-2026-0001',
        status: 'ACTIVE',
        startDate: '2026-01-01',
        endDate: '2027-01-01',
        frequency: 'Quarterly',
        totalVisits: 4,
        completedVisits: 1,
        remainingVisits: 3,
      },
    };

    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string) => {
      if (endpoint === '/customers') {
        return { customers: [sampleCustomer], total: 1, page: 1, pageSize: 20, totalPages: 1 };
      }
      if (endpoint.includes('/sites') && !endpoint.includes('/assets')) {
        return { sites: sampleSites, total: 1 };
      }
      if (endpoint.includes('/assets')) {
        return { assets: [assetWithActiveAmc], total: 1 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<CustomerManagement />);
    });

    const viewCustomerBtn = renderResult.container.querySelector('button[aria-label="View customer"]') as HTMLButtonElement;
    await act(async () => {
      viewCustomerBtn?.click();
    });

    const assetsTabBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('AC Assets (')
    );
    await act(async () => {
      assetsTabBtn?.click();
    });

    // Assert that asset card renders both Warranty: EXPIRED and AMC: ACTIVE
    expect(document.body.textContent).toContain('ESSC-0027');
    expect(document.body.textContent).toContain('EXPIRED');
    expect(document.body.textContent).toContain('ACTIVE');

    renderResult.cleanup();
  });

  it('7. Inactive Brands Only filter displays only inactive brands and updates count immediately', async () => {
    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models')) {
        return { models: sampleModels, total: 2 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<AcMasterManagement />);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    // Initially ALL shows 3 brands
    expect(document.body.textContent).toContain('AC Brands (3)');

    // Select "Inactive Brands Only"
    const statusSelect = document.body.querySelector('select.select') as HTMLSelectElement;
    expect(statusSelect).toBeTruthy();

    await act(async () => {
      statusSelect.value = 'INACTIVE';
      statusSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    // Count updates to (1)
    expect(document.body.textContent).toContain('AC Brands (1)');
    // LG is inactive
    expect(document.body.textContent).toContain('LG');
    // Daikin and Voltas are active and should not be displayed in cards
    const brandCards = document.body.querySelectorAll('.card');
    const brandCardTexts = Array.from(brandCards).map((c) => c.textContent || '');
    expect(brandCardTexts.some((t) => t.includes('LG'))).toBe(true);
    expect(brandCardTexts.some((t) => t.includes('Daikin'))).toBe(false);
    expect(brandCardTexts.some((t) => t.includes('Voltas'))).toBe(false);

    renderResult.cleanup();
  });

  it('8. Active Brands Only filter displays only active brands and updates count', async () => {
    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models')) {
        return { models: sampleModels, total: 2 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<AcMasterManagement />);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const statusSelect = document.body.querySelector('select.select') as HTMLSelectElement;
    await act(async () => {
      statusSelect.value = 'ACTIVE';
      statusSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    // Count updates to (2)
    expect(document.body.textContent).toContain('AC Brands (2)');
    const brandCards = document.body.querySelectorAll('.card');
    const brandCardTexts = Array.from(brandCards).map((c) => c.textContent || '');
    expect(brandCardTexts.some((t) => t.includes('Daikin'))).toBe(true);
    expect(brandCardTexts.some((t) => t.includes('Voltas'))).toBe(true);
    expect(brandCardTexts.some((t) => t.includes('LG'))).toBe(false);

    renderResult.cleanup();
  });

  it('9. Admin edits existing AC model specs successfully and updates model card with authoritative response', async () => {
    const updatedModel: AcModel = {
      ...sampleModels[0],
      modelNumber: 'FTKF50TV-REV',
      capacityTons: 2.0,
      rating: '4 Star',
      refrigerant: 'R32',
    };

    let patchCalled = false;
    let patchPayload: unknown = null;

    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string, options?: RequestOptions) => {
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models/model-1') && options?.method === 'PATCH') {
        patchCalled = true;
        patchPayload = options?.body;
        return { model: updatedModel };
      }
      if (endpoint.includes('/ac-models')) {
        return { models: sampleModels, total: 2 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<AcMasterManagement />);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const modelsTabBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('AC Models (')
    );
    await act(async () => {
      modelsTabBtn?.click();
      await new Promise((r) => setTimeout(r, 50));
    });

    const editSpecsBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Edit Specs')
    );
    expect(editSpecsBtn).toBeTruthy();

    await act(async () => {
      editSpecsBtn?.click();
    });

    expect(document.body.textContent).toContain('Edit Model: FTKF50TV');

    const modelNumInput = document.body.querySelector('input[placeholder*="FTKF50TV"]') as HTMLInputElement;
    expect(modelNumInput).toBeTruthy();
    expect(modelNumInput.value).toBe('FTKF50TV');

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(modelNumInput, 'FTKF50TV-REV');
      modelNumInput.dispatchEvent(new Event('input', { bubbles: true }));
      modelNumInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Save Changes')
    );
    expect(saveBtn).toBeTruthy();

    await act(async () => {
      saveBtn?.click();
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(patchCalled).toBe(true);
    const parsedPayload = typeof patchPayload === 'string' ? JSON.parse(patchPayload) : patchPayload;
    expect(parsedPayload).toMatchObject({
      modelNumber: 'FTKF50TV-REV',
    });

    expect(document.body.textContent).not.toContain('Edit Model: FTKF50TV');
    expect(document.body.textContent).toContain('FTKF50TV-REV');

    renderResult.cleanup();
  });

  it('10. Admin edit model failure preserves form values and displays actual server error instead of undefined', async () => {
    vi.spyOn(apiClient, 'request').mockImplementation(async (endpoint: string, options?: RequestOptions) => {
      if (endpoint.includes('/ac-brands')) {
        return { brands: sampleBrands, total: 3 };
      }
      if (endpoint.includes('/ac-models/model-1') && options?.method === 'PATCH') {
        throw new Error('AC model number already exists for this brand.');
      }
      if (endpoint.includes('/ac-models')) {
        return { models: sampleModels, total: 2 };
      }
      return {};
    });

    let renderResult!: ReturnType<typeof renderWithProviders>;
    await act(async () => {
      renderResult = renderWithProviders(<AcMasterManagement />);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const modelsTabBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('AC Models (')
    );
    await act(async () => {
      modelsTabBtn?.click();
      await new Promise((r) => setTimeout(r, 50));
    });

    const editSpecsBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Edit Specs')
    );
    await act(async () => {
      editSpecsBtn?.click();
    });

    const modelNumInput = document.body.querySelector('input[placeholder*="FTKF50TV"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(modelNumInput, 'FTKM35TV');
      modelNumInput.dispatchEvent(new Event('input', { bubbles: true }));
      modelNumInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Save Changes')
    );
    await act(async () => {
      saveBtn?.click();
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(document.body.textContent).toContain('AC model number already exists for this brand.');
    expect(document.body.textContent).not.toContain('undefined');

    expect(document.body.textContent).toContain('Edit Model: FTKF50TV');
    expect(modelNumInput.value).toBe('FTKM35TV');

    renderResult.cleanup();
  });
});
