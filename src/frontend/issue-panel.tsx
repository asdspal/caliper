import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconcilerImport from '@forge/react';
const ForgeReconciler = ((ForgeReconcilerImport as unknown as { default?: { render: (node: React.ReactNode) => void } }).default ??
  ForgeReconcilerImport) as { render: (node: React.ReactNode) => void };
import { invoke, view } from '@forge/bridge';
import { JiraIssuePanel } from '../ui/JiraIssuePanel.tsx';
import type { IssuePanelData } from '../ui/JiraIssuePanel.tsx';

function IssuePanelApp() {
  const [data, setData] = useState<IssuePanelData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const ctx = (await view.getContext()) as { extension?: { issue?: { key?: string } } };
      const issueKey = ctx.extension?.issue?.key ?? 'CAL-104';
      const result = (await invoke('getIssuePanelData', { issue_key: issueKey })) as IssuePanelData;
      setData(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Caliper shard.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return <JiraIssuePanel data={data} loading={loading} error={error} onRefresh={() => void load()} />;
}

ForgeReconciler.render(
  <React.StrictMode>
    <IssuePanelApp />
  </React.StrictMode>,
);
