import { useEffect, useState } from 'react';
import { apiClient } from '@/services/api/client';
import { healthApi } from '@/services/api/health';

const PROBE_MS = 15000;

/**
 * False once a request gets no answer (or the phone says it is offline), until the server answers again.
 * The phone saying it is online proves nothing, so the server is then asked.
 */
export function useConnection(): boolean {
  const [connected, setConnected] = useState(true);

  useEffect(() => {
    const unsubscribe = apiClient.onReachabilityChange(setConnected);
    const lost = () => setConnected(false);
    const ask = () => void healthApi.getHealth({ retries: 0, timeoutMs: PROBE_MS }).catch(() => {});
    window.addEventListener('offline', lost);
    window.addEventListener('online', ask);
    return () => {
      unsubscribe();
      window.removeEventListener('offline', lost);
      window.removeEventListener('online', ask);
    };
  }, []);

  useEffect(() => {
    if (connected) return;
    const timer = setInterval(
      () => void healthApi.getHealth({ retries: 0, timeoutMs: PROBE_MS }).catch(() => {}),
      PROBE_MS,
    );
    return () => clearInterval(timer);
  }, [connected]);

  return connected;
}
