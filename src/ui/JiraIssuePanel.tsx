import { Box, Button, Heading, Inline, SectionMessage, Spinner, Stack, Text } from '@forge/react';
import { rovo } from '@forge/bridge';
import { StateBadge } from './components/StateBadge.tsx';

export interface IssuePanelData {
  data_mode: 'LIVE' | 'FIXTURE';
  source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  service_fallbacks: string[];
  issue_key: string;
  shard: {
    shard_id: string;
    state: string;
    allowed_files: string[];
    forbidden_files: string[];
    adr_constraints: string[];
    repo_token_est: number;
    shard_token_est: number;
    reduction_pct: number;
    shard_hash: string;
  } | null;
  anchor: { anchored: boolean; label: 'ANCHORED' | 'UNANCHORED'; adr_constraint_count: number };
  metrics: { repo_token_est: number; shard_token_est: number; reduction_pct: number } | null;
  latest_audit: { audit_id: string; state: string; findings: unknown[]; brief_source: string } | null;
  trace_summary: {
    trace_id: string;
    state: string;
    agent_name: string;
    steps_count: number;
    files_touched_count: number;
    tests_run_count: number;
    tokens_used: number;
  } | null;
}

export interface JiraIssuePanelProps {
  data: IssuePanelData | null;
  loading?: boolean;
  error?: string;
  onRefresh?: () => void;
  onAskCaliper?: () => void;
}

export function JiraIssuePanel({ data, loading, error, onRefresh, onAskCaliper }: JiraIssuePanelProps) {
  const askCaliper = () => {
    if (onAskCaliper) {
      onAskCaliper();
      return;
    }
    void rovo
      .open({
        type: 'forge',
        agentKey: 'caliper',
        agentName: 'Caliper',
        prompt: data
          ? `Explain the Caliper shard and audit status for ${data.issue_key}. Cite the shard_id and audit_id.`
          : 'Explain the Caliper shard and audit status for this issue.',
      })
      .catch(() => undefined);
  };

  return (
    <Stack space="space.150">
      <Box>
        <Heading as="h1">Caliper</Heading>
        {data ? (
          <Inline space="space.100" alignBlock="center">
            <Text>Mode:</Text>
            <StateBadge state={data.data_mode} />
            <Text>Source:</Text>
            <StateBadge state={data.source_mode} />
            {data.service_fallbacks.length > 0 ? (
              <Text>{`Fallbacks: ${data.service_fallbacks.join(', ')}`}</Text>
            ) : null}
          </Inline>
        ) : null}
      </Box>
      {loading ? (
        <Box>
          <Spinner label="Loading Caliper shard" />
          <Text>Loading shard and audit data…</Text>
        </Box>
      ) : null}
      {error ? (
        <SectionMessage appearance="error" title="What happened">
          <Text>{error}</Text>
          <Text>What to do next: retry the request or seed the sample workspace from the admin page.</Text>
        </SectionMessage>
      ) : null}
      {!loading && !error && !data?.shard ? (
        <SectionMessage appearance="information" title="No shard exists yet">
          <Text>Open the Caliper admin page and choose “Seed sample project &amp; trace”, then refresh this panel.</Text>
        </SectionMessage>
      ) : null}
      {data?.shard ? (
        <>
          <Box>
            <Heading as="h2">{data.issue_key} · Task code shard</Heading>
            <StateBadge state={data.shard.state} />
            <Text>ADR anchor: {data.anchor.label}</Text>
            <Text>Shard hash: {data.shard.shard_hash}</Text>
          </Box>
          <Box>
            <Heading as="h3">Measured context</Heading>
            <Text>Repository token estimate: {data.shard.repo_token_est}</Text>
            <Text>Shard token estimate: {data.shard.shard_token_est}</Text>
            <Text>Reduction (measured): {data.shard.reduction_pct.toFixed(1)}%</Text>
          </Box>
          <Box>
            <Heading as="h3">Allowed files</Heading>
            {data.shard.allowed_files.length === 0 ? (
              <Text>No allowed files were selected.</Text>
            ) : (
              data.shard.allowed_files.map((file) => <Text key={file}>{file}</Text>)
            )}
          </Box>
          <Box>
            <Heading as="h3">Forbidden boundary</Heading>
            {data.shard.forbidden_files.length === 0 ? (
              <Text>No forbidden files matched this repository.</Text>
            ) : (
              data.shard.forbidden_files.map((file) => <Text key={file}>{file}</Text>)
            )}
          </Box>
          <Box>
            <Heading as="h3">ADR constraints</Heading>
            {data.shard.adr_constraints.length === 0 ? (
              <Text>UNANCHORED: no ADR constraint is available for this issue.</Text>
            ) : (
              data.shard.adr_constraints.map((constraint) => <Text key={constraint}>{constraint}</Text>)
            )}
          </Box>
          <Box>
            <Heading as="h3">Latest audit</Heading>
            {data.latest_audit ? (
              <>
                <StateBadge state={data.latest_audit.state} />
                <Text>Audit: {data.latest_audit.audit_id}</Text>
                <Text>Brief source: {data.latest_audit.brief_source}</Text>
                <Text>Findings: {data.latest_audit.findings.length}</Text>
              </>
            ) : (
              <Text>No audit exists for this issue yet.</Text>
            )}
          </Box>
          <Box>
            <Heading as="h3">Trace summary</Heading>
            {data.trace_summary ? (
              <>
                <Text>Trace: {data.trace_summary.trace_id}</Text>
                <Text>State: {data.trace_summary.state}</Text>
                <Text>Agent: {data.trace_summary.agent_name}</Text>
                <Text>
                  Steps: {data.trace_summary.steps_count} · Files: {data.trace_summary.files_touched_count} · Tests:{' '}
                  {data.trace_summary.tests_run_count} · Tokens: {data.trace_summary.tokens_used}
                </Text>
              </>
            ) : (
              <Text>No trace is attached to the latest audit.</Text>
            )}
          </Box>
        </>
      ) : null}
      <Box>
        <Button appearance="default" onClick={onRefresh}>
          Refresh shard
        </Button>{' '}
        <Button appearance="primary" onClick={askCaliper}>
          Ask @Caliper
        </Button>
      </Box>
    </Stack>
  );
}

export default JiraIssuePanel;
