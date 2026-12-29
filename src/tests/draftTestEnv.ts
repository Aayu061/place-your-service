import { vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

/*
 * A fresh, empty phone database for one test. fake-indexeddb copies values with Node's structuredClone, which
 * cannot copy a jsdom Blob, so Node's Blob stands in for the browser's.
 */
export function freshPhoneStorage() {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('Blob', NodeBlob);
}
