import React, { useCallback, useEffect, useState } from 'react';
import { apiClient, ApiError } from '@/services/api/client';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { useToast } from '@/components/ui/useToast';
import { useAuth } from '@/hooks/useAuth';
import { ResendDiagnosticsPanel } from '@/components/email/ResendDiagnosticsPanel';
import { GstSettingsCard } from '@/components/payments/GstSettingsCard';
import { dateOnly, formGridStyle, labelStyle, sectionStyle } from './workspaceShared';
import {
  Server,
  Database,
  Cpu,
  Activity,
  Download,
  AlertTriangle,
  Bug,
  ExternalLink,
} from 'lucide-react';

interface TelemetryHealth {
  timestamp: string;
  status: 'HEALTHY' | 'DEGRADED' | 'DOWN';
  uptimeSeconds: number;
  cpu: { processCpuPercent: number; cores: number };
  memory: { heapUsedMb: number; heapTotalMb: number; heapUsagePercent: number };
  database: { status: string; latencyMs: number; details?: string };
}

interface CrashSummary {
  id: string;
  service_name: string;
  error_level: string;
  message: string;
  error_name?: string;
  created_at: string;
  resolved: boolean;
}

export const SettingsWorkspace: React.FC<{ onNavigate?: (item: string) => void }> = ({ onNavigate }) => {
  const { user } = useAuth();
  const { showToast } = useToast();
  const isAdmin = user?.role === 'ADMIN';

  const [health, setHealth] = useState<{
    service: string;
    status: string;
    environment: string;
    timestamp: string;
    database?: { connected: boolean; latencyMs?: number };
  } | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryHealth | null>(null);
  const [crashes, setCrashes] = useState<CrashSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setHealth(await apiClient.get('/health/ready'));

      if (isAdmin) {
        // Fetch Admin Telemetry & Crashes
        setTelemetry(await apiClient.get<TelemetryHealth>('/admin/telemetry/health'));
        setCrashes(await apiClient.get<CrashSummary[]>('/admin/telemetry/crashes?limit=5'));
      }
    } catch (error) {
      setHealth(null);
      setTelemetry(null);
      showToast({
        type: 'error',
        title: 'Telemetry check failed',
        message: error instanceof ApiError ? error.message : 'The server did not return a readiness state.',
      });
    } finally {
      setLoading(false);
    }
  }, [isAdmin, showToast]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleDownloadBackup = async () => {
    setDownloading(true);
    try {
      const blob = await apiClient.download('/admin/database/backup', { format: 'json' });
      const objectUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `pys_supabase_backup_${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(objectUrl);
      document.body.removeChild(a);

      showToast({
        type: 'success',
        title: 'Snapshot Downloaded',
        message: 'Saved database JSON replica snapshot to your PC.',
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast({
        type: 'error',
        title: 'Download Failed',
        message: msg || 'Could not stream replica.',
      });
    } finally {
      setDownloading(false);
    }
  };

  const handleOpenServerWorkspace = () => {
    if (onNavigate) {
      onNavigate('server-management');
    } else {
      window.location.hash = 'server-management';
    }
  };

  const unresolvedCrashes = crashes.filter((c) => !c.resolved);

  return (
    <section style={sectionStyle}>
      <div>
        <h1 style={{ margin: 0 }}>System Status &amp; Admin Settings</h1>
        <p style={{ color: 'var(--text-secondary)' }}>
          Live API readiness, Server &amp; Database health gauges, Resend delivery diagnostics, and crash bug reports.
        </p>
      </div>

      {/* ADMIN-ONLY SERVER & DATABASE HEALTH GAUGES */}
      {isAdmin && (
        <Card style={{ borderColor: unresolvedCrashes.length > 0 ? 'var(--color-danger)' : undefined }}>
          <CardHeader style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <CardTitle style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Server size={18} style={{ color: 'var(--color-brand)' }} />
                Admin Server &amp; Database Health
                <Badge variant="brand">Admin Only</Badge>
              </CardTitle>
              <p style={{ margin: '4px 0 0', color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>
                Real-time compute utilization, PostgreSQL connection pool latency, and automated crash inspector.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Download size={14} />}
                onClick={handleDownloadBackup}
                isLoading={downloading}
              >
                Download DB Backup
              </Button>
              <Button
                variant="primary"
                size="sm"
                leftIcon={<ExternalLink size={14} />}
                onClick={handleOpenServerWorkspace}
              >
                Open Full Server Workspace
              </Button>
            </div>
          </CardHeader>
          <CardBody>
            {/* Live Metrics Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 'var(--space-3)', marginBottom: 'var(--space-4)' }}>
              <div style={{ padding: '12px', background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)' }}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Cpu size={14} /> CPU PROCESS LOAD
                </div>
                <div style={{ fontSize: '18px', fontWeight: 800, marginTop: 4 }}>
                  {telemetry ? `${telemetry.cpu.processCpuPercent}%` : '–'}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{telemetry ? `${telemetry.cpu.cores} Cores` : 'Not known'}</div>
              </div>

              <div style={{ padding: '12px', background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)' }}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Activity size={14} /> HEAP MEMORY
                </div>
                <div style={{ fontSize: '18px', fontWeight: 800, marginTop: 4 }}>
                  {telemetry ? `${telemetry.memory.heapUsedMb} MB` : '–'}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  {telemetry ? `${telemetry.memory.heapUsagePercent}% used` : 'Not known'}
                </div>
              </div>

              <div style={{ padding: '12px', background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)' }}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Database size={14} /> DB LATENCY
                </div>
                <div style={{ fontSize: '18px', fontWeight: 800, marginTop: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span>{telemetry ? `${telemetry.database.latencyMs} ms` : '–'}</span>
                  {telemetry && (
                    <Badge variant={telemetry.database.status === 'ONLINE' ? 'success' : telemetry.database.status === 'SLOW' ? 'warning' : 'danger'}>
                      {telemetry.database.status === 'ONLINE' ? 'Healthy' : telemetry.database.status === 'SLOW' ? 'Slow' : 'Not reachable'}
                    </Badge>
                  )}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{telemetry?.database.details || 'Not known'}</div>
              </div>

              <div style={{ padding: '12px', background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)' }}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Bug size={14} /> ACTIVE CRASH ALERTS
                </div>
                <div style={{ fontSize: '18px', fontWeight: 800, marginTop: 4 }}>
                  {unresolvedCrashes.length} Incidents
                </div>
                <div style={{ fontSize: '11px', color: unresolvedCrashes.length > 0 ? 'var(--color-danger)' : 'var(--color-success)' }}>
                  {unresolvedCrashes.length > 0 ? 'Requires Inspection' : 'All Clear'}
                </div>
              </div>
            </div>

            {/* Crash Warning Banner if any error caught */}
            {unresolvedCrashes.length > 0 && (
              <div
                style={{
                  padding: '12px 16px',
                  borderRadius: 'var(--radius-md)',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.25)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <AlertTriangle size={20} style={{ color: 'var(--color-danger)', flexShrink: 0 }} />
                  <div>
                    <strong style={{ fontSize: '12px', color: 'var(--color-danger)' }}>
                      Active Bug / Crash Detected: {unresolvedCrashes[0].error_name || 'ServerError'} [{unresolvedCrashes[0].service_name}]
                    </strong>
                    <div style={{ fontSize: '11px', color: 'var(--text-primary)', marginTop: 2 }}>
                      {unresolvedCrashes[0].message}
                    </div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={handleOpenServerWorkspace}
                >
                  Inspect in Workspace &rarr;
                </Button>
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {/* STANDARD SERVICE READINESS */}
      <Card>
        <CardHeader>
          <CardTitle>Service Readiness</CardTitle>
        </CardHeader>
        <CardBody>
          {loading ? (
            <div role="status">Checking service…</div>
          ) : health ? (
            <dl style={formGridStyle}>
              <div>
                <dt style={labelStyle}>API</dt>
                <dd>
                  {health.service} · {health.status}
                </dd>
              </div>
              <div>
                <dt style={labelStyle}>Environment</dt>
                <dd>{health.environment}</dd>
              </div>
              <div>
                <dt style={labelStyle}>Database</dt>
                <dd>{health.database?.connected ? `Connected · ${health.database.latencyMs} ms` : 'Not connected'}</dd>
              </div>
              <div>
                <dt style={labelStyle}>Checked</dt>
                <dd>{dateOnly(health.timestamp)}</dd>
              </div>
            </dl>
          ) : (
            <p>Service readiness could not be loaded.</p>
          )}
          <Button variant="secondary" onClick={() => void refresh()} isLoading={loading}>
            Refresh status
          </Button>
        </CardBody>
      </Card>

      <GstSettingsCard canEdit={isAdmin} />

      <ResendDiagnosticsPanel />
    </section>
  );
};

export default SettingsWorkspace;
