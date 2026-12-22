import { useState } from 'react';
import { Box, Button, Heading, Inline, SectionMessage, Spinner, Stack, Text, Textfield } from '@forge/react';
import { StateBadge } from './components/StateBadge.tsx';

export interface FindingView {
  finding_id: string;
  code: string;
  severity: string;
  target_path: string | null;
  evidence_ref: string;
  message: string;
}

export interface OverrideView {
  override_id: string;
  audit_id: string;
  requested_by: string;
  decided_by: string | null;
  rationale: string;
  state: string;
  created_at: string;
  decided_at: string | null;
}

export interface PrAuditGlanceData {
  data_mode: 'LIVE' | 'FIXTURE';
  source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  service_fallbacks: string[];
  issue_key: string;
  pr_id: string;
  audit: {
    audit_id: string;
    issue_key: string;
    pr_id: string;
    commit_sha: string;
    shard_id: string;
    state: string;
    findings: FindingView[];
    brief_text: string;
    brief_source: string;
    is_latest: boolean;
  } | null;
  boundary_findings: FindingView[];
  loop_findings: FindingView[];
  brief_source: string | null;
  override_status: OverrideView[];
  override_eligible: boolean;
}

export interface PrAuditGlanceProps {
  data: PrAuditGlanceData | null;
  loading?: boolean;
  error?: string;
  onRequestOverride?: (auditId: string, rationale: string) => void | Promise<void>;
  onDecideOverride?: (overrideId: string, decision: 'APPROVED' | 'REJECTED', rationale: string) => void | Promise<void>;
}

export function PrAuditGlance({ data, loading, error, onRequestOverride, onDecideOverride }: PrAuditGlanceProps) {
  const [requestRationale, setRequestRationale] = useState('');
  const [decisionRationale, setDecisionRationale] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const submitRequest = () => {
    if (!data?.audit) return;
    if (requestRationale.trim().length < 12) {
      setFormError('Override rationale must be at least 12 non-whitespace characters.');
      return;
    }
    setFormError(null);
    void onRequestOverride?.(data.audit.audit_id, requestRationale.trim());
  };

  const submitDecision = (overrideId: string, decision: 'APPROVED' | 'REJECTED') => {
    if (decisionRationale.trim().length === 0) {
      setFormError('A decision rationale is required.');
      return;
    }
    setFormError(null);
    void onDecideOverride?.(overrideId, decision, decisionRationale.trim());
  };

  return (
    <Stack space="space.150">
      <Box>
        <Heading as="h1">PR Audit Glance</Heading>
        {data ? (
          <Inline space="space.100" alignBlock="center">
            <Text>{`PR #${data.pr_id} · ${data.issue_key} · Mode:`}</Text>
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
          <Spinner label="Loading audit" />
          <Text>Loading audit evidence…</Text>
        </Box>
      ) : null}
      {error ? (
        <SectionMessage appearance="error" title="What happened">
          <Text>{error}</Text>
          <Text>What to do next: check access or retry the request.</Text>
        </SectionMessage>
      ) : null}
      {!loading && !error && !data?.audit ? (
        <SectionMessage appearance="information" title="No audit exists yet">
          <Text>Submit an execution trace for this PR commit to create an audit.</Text>
        </SectionMessage>
      ) : null}
      {data?.audit ? (
        <>
          <Box>
            <Heading as="h2">
              PR #{data.pr_id} · commit {data.audit.commit_sha}
            </Heading>
            <StateBadge state={data.audit.state} />
            <Text>Audit: {data.audit.audit_id}</Text>
            <Text>Shard: {data.audit.shard_id}</Text>
            <Text>Findings: {data.audit.findings.length}</Text>
          </Box>
          <Box>
            <Heading as="h3">Boundary classifications</Heading>
            {data.boundary_findings.length === 0 ? (
              <Text>No boundary findings were recorded.</Text>
            ) : (
              data.boundary_findings.map((finding) => (
                <Box key={finding.finding_id}>
                  <Text>
                    Changed file: {finding.target_path ?? 'none'} · boundary: {finding.code} · evidence:{' '}
                    {finding.evidence_ref}
                  </Text>
                  <StateBadge state={finding.severity} />
                  <Text>{finding.message}</Text>
                </Box>
              ))
            )}
          </Box>
          <Box>
            <Heading as="h3">Loop and test warnings</Heading>
            {data.loop_findings.length === 0 ? (
              <Text>No loop or test findings were recorded.</Text>
            ) : (
              data.loop_findings.map((finding) => (
                <Box key={finding.finding_id}>
                  <StateBadge state={finding.severity} />
                  <Text>
                    {finding.code} · {finding.target_path ?? 'none'} · evidence: {finding.evidence_ref}
                  </Text>
                  <Text>{finding.message}</Text>
                </Box>
              ))
            )}
          </Box>
          <Box>
            <Heading as="h3">Deterministic brief</Heading>
            <Text>Brief source: {data.brief_source ?? data.audit.brief_source}</Text>
            <Text>{data.audit.brief_text}</Text>
          </Box>
          <Box>
            <Heading as="h3">Override requests</Heading>
            {data.override_status.length === 0 ? (
              <Text>No override has been requested.</Text>
            ) : (
              data.override_status.map((override) => (
                <Box key={override.override_id}>
                  <StateBadge state={override.state} />
                  <Text>Requester: {override.requested_by}</Text>
                  <Text>Rationale: {override.rationale}</Text>
                  <Text>Decided by: {override.decided_by ?? 'pending'}</Text>
                  {override.state === 'REQUESTED' ? (
                    <Box>
                      <Textfield
                        name={`decision-rationale-${override.override_id}`}
                        aria-labelledby={`decision-label-${override.override_id}`}
                        value={decisionRationale}
                        placeholder="Decision rationale"
                        onChange={(event) => setDecisionRationale(String(event.target.value ?? ''))}
                      />
                      <Button appearance="primary" onClick={() => submitDecision(override.override_id, 'APPROVED')}>
                        Approve override
                      </Button>{' '}
                      <Button appearance="default" onClick={() => submitDecision(override.override_id, 'REJECTED')}>
                        Reject override
                      </Button>
                    </Box>
                  ) : null}
                </Box>
              ))
            )}
          </Box>
          {data.override_eligible ? (
            <Box>
              <Heading as="h3">Request override</Heading>
              <Text>A different project administrator must decide the request; self-approval is never offered.</Text>
              <Textfield
                name="override-rationale"
                aria-labelledby="override-rationale-label"
                value={requestRationale}
                placeholder="Rationale (at least 12 characters)"
                onChange={(event) => setRequestRationale(String(event.target.value ?? ''))}
              />
              <Button appearance="primary" onClick={submitRequest}>
                Request override
              </Button>{' '}
              <Button appearance="default" onClick={() => setRequestRationale('')}>
                Return to agent
              </Button>
            </Box>
          ) : (
            <Text>Override is unavailable because the audit is not VIOLATION_BLOCKED.</Text>
          )}
          {formError ? (
            <SectionMessage appearance="error" title="Check the form">
              <Text>{formError}</Text>
            </SectionMessage>
          ) : null}
        </>
      ) : null}
    </Stack>
  );
}

export default PrAuditGlance;
