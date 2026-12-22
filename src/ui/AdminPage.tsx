import { useState } from 'react';
import { Box, Button, Heading, Inline, SectionMessage, Spinner, Stack, Text, Textfield, Toggle } from '@forge/react';
import { StateBadge } from './components/StateBadge.tsx';

export interface AdminDiagnosticsView {
  data_mode: 'LIVE' | 'FIXTURE';
  source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  service_fallbacks: string[];
  config: {
    llm_enabled: boolean;
    llm_token_cap: number;
    bitbucket_base_url: string;
    a2a_endpoint_url: string;
    a2a_allowed_hosts: string[];
  };
  health_codes: string[];
  counts: Record<string, number>;
  j4_missing_trace: { deadline_hours: number; due_audits: number; batch_cap: number };
  j3_retention: { policy_authorized: boolean; retention_days: number; batch_cap: number };
  seed: { seed_key: string; completed: boolean; mode: string } | null;
}

export interface AdminPageProps {
  diagnostics: AdminDiagnosticsView | null;
  loading?: boolean;
  error?: string;
  seedMessage?: string;
  onSeed?: () => void | Promise<void>;
  onSaveConfig?: (patch: Record<string, unknown>) => void | Promise<void>;
}

export function AdminPage({ diagnostics, loading, error, seedMessage, onSeed, onSaveConfig }: AdminPageProps) {
  const config = diagnostics?.config;
  const [bitbucketUrl, setBitbucketUrl] = useState(config?.bitbucket_base_url ?? 'https://api.bitbucket.org/2.0');
  const [a2aUrl, setA2aUrl] = useState(config?.a2a_endpoint_url ?? '');
  const [a2aHosts, setA2aHosts] = useState((config?.a2a_allowed_hosts ?? []).join(', '));
  const [llmEnabled, setLlmEnabled] = useState(config?.llm_enabled ?? false);
  const [llmCap, setLlmCap] = useState(String(config?.llm_token_cap ?? 4096));
  const [saveError, setSaveError] = useState<string | null>(null);

  const save = () => {
    const cap = Number(llmCap);
    if (!Number.isInteger(cap) || cap < 1 || cap > 4096) {
      setSaveError('LLM token cap must be an integer between 1 and 4096.');
      return;
    }
    if (a2aUrl && !a2aUrl.startsWith('https://')) {
      setSaveError('A2A endpoint URL must use HTTPS or be left empty.');
      return;
    }
    setSaveError(null);
    void onSaveConfig?.({
      bitbucket_base_url: bitbucketUrl,
      a2a_endpoint_url: a2aUrl,
      a2a_allowed_hosts: a2aHosts
        .split(',')
        .map((host) => host.trim())
        .filter(Boolean),
      llm_enabled: llmEnabled,
      llm_token_cap: cap,
    });
  };

  return (
    <Stack space="space.200">
      <Box>
        <Heading as="h1">Caliper setup</Heading>
        <Text>Site administrator controls. No credential values are displayed or echoed.</Text>
        {diagnostics ? (
          <Inline space="space.100" alignBlock="center">
            <Text>Mode:</Text>
            <StateBadge state={diagnostics.data_mode} />
            <Text>Source:</Text>
            <StateBadge state={diagnostics.source_mode} />
            {diagnostics.service_fallbacks.length > 0 ? (
              <Text>{`Fallbacks: ${diagnostics.service_fallbacks.join(', ')}`}</Text>
            ) : null}
          </Inline>
        ) : null}
      </Box>
      {loading ? (
        <Box>
          <Spinner label="Loading diagnostics" />
          <Text>Loading workspace diagnostics…</Text>
        </Box>
      ) : null}
      {error ? (
        <SectionMessage appearance="error" title="What happened">
          <Text>{error}</Text>
          <Text>What to do next: confirm site administrator permission and retry.</Text>
        </SectionMessage>
      ) : null}
      <Box>
        <Heading as="h2">Sample workspace</Heading>
        <Button appearance="primary" onClick={() => void onSeed?.()}>
          Seed sample project &amp; trace
        </Button>
        {seedMessage ? (
          <SectionMessage appearance="success" title="Seed result">
            <Text>{seedMessage}</Text>
          </SectionMessage>
        ) : null}
        <Text>
          Fixture seed: {diagnostics?.seed ? `${diagnostics.seed.seed_key} completed=${String(diagnostics.seed.completed)} mode=${diagnostics.seed.mode}` : 'not run'}
        </Text>
      </Box>
      <Box>
        <Heading as="h2">Repository and A2A settings</Heading>
        <Text>Bitbucket base URL</Text>
        <Textfield
          name="bitbucket_base_url"
          value={bitbucketUrl}
          onChange={(event) => setBitbucketUrl(String(event.target.value ?? ''))}
        />
        <Text>A2A endpoint URL (empty keeps dispatch SKIPPED)</Text>
        <Textfield
          name="a2a_endpoint_url"
          value={a2aUrl}
          onChange={(event) => setA2aUrl(String(event.target.value ?? ''))}
        />
        <Text>A2A allowed hosts (comma separated)</Text>
        <Textfield
          name="a2a_allowed_hosts"
          value={a2aHosts}
          onChange={(event) => setA2aHosts(String(event.target.value ?? ''))}
        />
      </Box>
      <Box>
        <Heading as="h2">Optional LLM wording</Heading>
        <Text>LLM wording is disabled by default and only rewrites the deterministic brief.</Text>
        <Toggle
          id="llm-enabled"
          label="Enable optional LLM brief wording"
          isChecked={llmEnabled}
          onChange={(event) => setLlmEnabled(Boolean(event.target.checked))}
        />
        <Text>LLM token cap (1–4096)</Text>
        <Textfield
          name="llm_token_cap"
          value={llmCap}
          onChange={(event) => setLlmCap(String(event.target.value ?? ''))}
        />
        <Text>
          Pending change preview: LLM {llmEnabled ? 'enabled' : 'disabled'}, cap {llmCap}; A2A{' '}
          {a2aUrl ? `configured for ${a2aUrl}` : 'empty (SKIPPED)'}.
        </Text>
        <Button appearance="default" onClick={save}>
          Save settings
        </Button>
        {saveError ? (
          <SectionMessage appearance="error" title="Check the settings">
            <Text>{saveError}</Text>
          </SectionMessage>
        ) : null}
      </Box>
      <Box>
        <Heading as="h2">Diagnostics</Heading>
        {diagnostics ? (
          <>
            <Text>Health: {diagnostics.health_codes.join(', ')}</Text>
            <Text>
              Records: shards={diagnostics.counts.shards} traces={diagnostics.counts.traces} audits={diagnostics.counts.audits}{' '}
              overrides={diagnostics.counts.overrides} a2a_jobs={diagnostics.counts.a2a_jobs}
            </Text>
            <Text>
              J4 missing-trace reconciliation: deadline {diagnostics.j4_missing_trace.deadline_hours}h, due{' '}
              {diagnostics.j4_missing_trace.due_audits}, batch cap {diagnostics.j4_missing_trace.batch_cap}
            </Text>
            <Text>
              J3 retention cleanup: policy {diagnostics.j3_retention.policy_authorized ? 'authorized' : 'default off (pending Q-11)'}, retention{' '}
              {diagnostics.j3_retention.retention_days} days, batch cap {diagnostics.j3_retention.batch_cap}
            </Text>
          </>
        ) : (
          <Text>No diagnostics loaded.</Text>
        )}
      </Box>
    </Stack>
  );
}

export default AdminPage;
