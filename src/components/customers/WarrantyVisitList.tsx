import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { apiClient } from '@/services/api/client';
import { formatDate } from '@/utils/formatters';

interface WarrantyVisit {
  id: string;
  scheduleNumber: string;
  visitNumber: number;
  scheduledDate: string;
  plannedServiceType: string | null;
  status: string;
  technicianName: string | null;
}

const TYPE: Record<string, string> = { DRY_SERVICE: 'Dry', JET_SERVICE: 'Jet', PUMPDOWN_SERVICE: 'Pumpdown' };

/** The free visits PYS planned for the warranty of one AC. Give it a `key` per AC. */
export function WarrantyVisitList({ assetId }: { assetId: string }) {
  const [visits, setVisits] = useState<WarrantyVisit[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    apiClient
      .get<{ visits: WarrantyVisit[] }>(`/assets/${assetId}/warranty-visits`)
      .then((res) => current && setVisits(res.visits ?? []))
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [assetId]);

  const muted = { color: 'var(--text-muted)', marginTop: '6px' };
  if (failed) return <div style={muted}>The visit dates could not be loaded. Close and open this AC again.</div>;
  if (!visits) return <div style={muted}>Loading visit dates...</div>;
  if (visits.length === 0) return <div style={muted}>No warranty visits are planned.</div>;

  return (
    <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: '6px' }}>
      {visits.map((v) => (
        <li key={v.id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <span>
            Visit {v.visitNumber}: <strong>{formatDate(v.scheduledDate)}</strong>
            {v.plannedServiceType ? ` (${TYPE[v.plannedServiceType] ?? 'Service'})` : ''}
            {v.technicianName ? `, ${v.technicianName}` : ''}
          </span>
          <Badge variant={v.status === 'COMPLETED' ? 'success' : v.status === 'OVERDUE' ? 'danger' : v.status === 'DUE' ? 'warning' : 'neutral'}>
            {v.status.replace('_', ' ')}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
