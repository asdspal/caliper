import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconcilerImport from '@forge/react';
const ForgeReconciler = ((ForgeReconcilerImport as unknown as { default?: { render: (node: React.ReactNode) => void } }).default ??
  ForgeReconcilerImport) as { render: (node: React.ReactNode) => void };
import { invoke, view } from '@forge/bridge';
import { PrAuditGlance } from '../ui/PrAuditGlance.tsx';
import type { PrAuditGlanceData } from '../ui/PrAuditGlance.tsx';

function PrAuditApp() {
  const [data, setData] = useState<PrAuditGlanceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const ctx = (await view.getContext()) as {
        extension?: { issue?: { key?: string }; pullRequest?: { id?: string | number } };
      };
      const issueKey = ctx.extension?.issue?.key ?? 'CAL-104';
      const prId = String(ctx.extension?.pullRequest?.id ?? '84');
      const result = (await invoke('getPrAuditGlance', { issue_key: issueKey, pr_id: prId })) as PrAuditGlanceData;
      setData(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load PR audit glance.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRequestOverride = useCallback(
    async (auditId: string, rationale: string) => {
      try {
        await invoke('requestOverride', { audit_id: auditId, rationale });
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to request override.');
      }
    },
    [load],
  );

  const handleDecideOverride = useCallback(
    async (overrideId: string, decision: 'APPROVED' | 'REJECTED', rationale: string) => {
      try {
        await invoke('decideOverride', { override_id: overrideId, decision, rationale });
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to record override decision.');
      }
    },
    [load],
  );

  return (
    <PrAuditGlance
      data={data}
      loading={loading}
      error={error}
      onRequestOverride={handleRequestOverride}
      onDecideOverride={handleDecideOverride}
    />
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <PrAuditApp />
  </React.StrictMode>,
);
