import { afterEach } from 'vitest';

afterEach(() => {
  // A test of the service worker runs without a window.
  if (typeof window !== 'undefined') window.history.replaceState({}, '', '/');
});

/**
 * Unit tests never use the real network. A request a test has not mocked (for example a page that loads
 * its own data while the test only checks the layout) used to go to http://localhost:5000 for real. On CI
 * the connection error could arrive after the test file had finished and jsdom was torn down; the page's
 * catch/finally then called setState and React threw "window is not defined" (unhandled rejection = red CI).
 * Here such a request simply never answers, so nothing runs after the test. Tests that need an answer mock
 * `apiClient` or stub `fetch` themselves (vi.stubGlobal / vi.spyOn), which replaces this default.
 */
globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
