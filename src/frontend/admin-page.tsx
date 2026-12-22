import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconcilerImport from '@forge/react';
const ForgeReconciler = ((ForgeReconcilerImport as unknown as { default?: { render: (node: React.ReactNode) => void } }).default ??
  ForgeReconcilerImport) as { render: (node: React.ReactNode) => void };
import { invoke } from '@forge/bridge';
import { AdminPage } from '../ui/AdminPage.tsx';
import type { AdminDiagnosticsView } from '../ui/AdminPage.tsx';

function AdminPageApp() {
  const [diagnostics, setDiagnostics] = useState<AdminDiagnosticsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);
  const [seedMessage, setSeedMessage] = useState<string | undefined>(undefined);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const result = (await invoke('getAdminDiagnostics')) as AdminDiagnosticsView;
      setDiagnostics(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load workspace diagnostics.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSeed = useCallback(async () => {
    setError(undefined);
    try {
      const result = (await invoke('seedFixtureWorkspace')) as { message?: string };
      setSeedMessage(result.message ?? 'Sample workspace seeded.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to seed sample workspace.');
    }
  }, [load]);

  const handleSaveConfig = useCallback(
    async (patch: Record<string, unknown>) => {
      setError(undefined);
      try {
        await invoke('updateWorkspaceConfig', patch);
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to save settings.');
      }
    },
    [load],
  );

  return (
    <AdminPage
      diagnostics={diagnostics}
      loading={loading}
      error={error}
      seedMessage={seedMessage}
      onSeed={handleSeed}
      onSaveConfig={handleSaveConfig}
    />
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <AdminPageApp />
  </React.StrictMode>,
);
