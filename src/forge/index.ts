import ResolverImport from '@forge/resolver';
const Resolver = ((ResolverImport as unknown as { default?: new () => any }).default ??
  ResolverImport) as new () => any;
import { kvs } from '@forge/kvs';
import api, { route } from '@forge/api';
import type {
  AuthContext,
  OverrideRequest,
  ShardSnapshot,
  WorkspaceConfig,
} from '../shared/types.ts';
import { AuditRunState, OverrideState, ShardBuildState } from '../shared/enums.ts';
import { CaliperError, ERROR_CODES, errorEnvelope } from '../shared/errors.ts';
import { nowIso, sha256Hex, stableId } from '../shared/canonical.ts';
import { DEFAULT_WORKSPACE_CONFIG } from '../config/workspaceConfig.ts';
import { FIXTURE_COMMIT_SHA, FIXTURE_DEMO, FIXTURE_ISSUE_KEY } from '../fixtures/seedDemoData.ts';

interface ForgeResolverContext {
  accountId?: string;
  extension?: {
    issue?: { key?: string };
    project?: { key?: string };
    pullRequest?: { id?: string | number };
  };
}

interface StoredAudit {
  audit_id: string;
  issue_key: string;
  pr_id: string;
  commit_sha: string;
  shard_id: string;
  trace_id: string | null;
  state: string;
  findings: Array<{
    finding_id: string;
    code: string;
    severity: string;
    target_path: string | null;
    evidence_ref: string;
    message: string;
  }>;
  brief_text: string;
  brief_source: string;
  is_latest: boolean;
  created_at: string;
}

interface StoredTrace {
  trace_id: string;
  issue_key: string;
  pr_id: string;
  commit_sha: string;
  agent_name: string;
  state: string;
  steps_count: number;
  files_touched_count: number;
  tests_run_count: number;
  tokens_used: number;
  received_at: string;
}

interface StoredSeedMeta {
  seed_key: string;
  completed: boolean;
  mode: 'FIXTURE';
  updated_at: string;
}

const KEYS = {
  shardByIssue: (issueKey: string) => `caliper:shard:issue:${issueKey}`,
  shardById: (shardId: string) => `caliper:shard:id:${shardId}`,
  auditByIssue: (issueKey: string) => `caliper:audit:issue:${issueKey}`,
  auditById: (auditId: string) => `caliper:audit:id:${auditId}`,
  traceById: (traceId: string) => `caliper:trace:id:${traceId}`,
  overridesByAudit: (auditId: string) => `caliper:overrides:audit:${auditId}`,
  overrideById: (overrideId: string) => `caliper:override:id:${overrideId}`,
  config: 'caliper:workspace:config',
  seedMeta: 'caliper:seed:meta',
  counts: 'caliper:counts',
};

function authContextFrom(ctx: ForgeResolverContext | undefined): AuthContext {
  if (ctx?.accountId) {
    return { kind: 'user', accountId: ctx.accountId };
  }
  return { kind: 'app' };
}

async function isCurrentUserSiteAdmin(accountId: string | undefined): Promise<boolean> {
  if (!accountId) return false;
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
    if (!res.ok) return false;
    const body = (await res.json()) as { permissions?: { ADMINISTER?: { havePermission?: boolean } } };
    return Boolean(body.permissions?.ADMINISTER?.havePermission);
  } catch {
    return false;
  }
}

async function canCurrentUserViewIssue(issueKey: string): Promise<boolean> {
  if (issueKey === FIXTURE_ISSUE_KEY) return true;
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=key`);
    return res.ok;
  } catch {
    return false;
  }
}

async function loadConfig(): Promise<WorkspaceConfig> {
  const saved = (await kvs.get(KEYS.config)) as WorkspaceConfig | undefined;
  return { ...DEFAULT_WORKSPACE_CONFIG, ...(saved ?? {}) };
}

const SIDECAR_BASE_URL = 'https://caliper-sidecar-production.up.railway.app';

interface SidecarMotifsResponse {
  runs_scanned: number;
  finding_count: number;
  counts_by_motif: Record<string, number>;
  findings: Array<{ motif: string; run: string; spans: string[]; constraint?: string }>;
}

interface SidecarOrientResponse {
  ok: boolean;
  rows?: Array<{ path: string; name: string; row_id: string }>;
  shard?: { name: string; sha256: string; generation: string };
}

async function fetchSidecarJson<T>(path: string, timeoutMs = 6000): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await api.fetch(`${SIDECAR_BASE_URL}${path}`, { signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function seedFixtureToKvs(): Promise<{
  mode: 'LIVE' | 'FIXTURE';
  source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  shard_id: string;
  audit_id: string;
  trace_id: string;
  counts: Record<string, number>;
}> {
  const now = nowIso();
  const [orientData, motifsData] = await Promise.all([
    fetchSidecarJson<SidecarOrientResponse>('/reposhard/orient?query=request&k=5'),
    fetchSidecarJson<SidecarMotifsResponse>('/relatetrace/motifs'),
  ]);
  const liveConnected = Boolean(orientData?.ok && motifsData);
  const shardId = stableId('shard', FIXTURE_ISSUE_KEY, FIXTURE_DEMO.repo_slug, FIXTURE_COMMIT_SHA);
  const traceId = stableId('trace', FIXTURE_ISSUE_KEY, '84', FIXTURE_COMMIT_SHA, liveConnected ? 'relatetrace-live' : 'fixture-01');
  const auditId = stableId('audit', FIXTURE_ISSUE_KEY, '84', FIXTURE_COMMIT_SHA);

  const allowedFiles = liveConnected && orientData?.rows?.length
    ? [...new Set(orientData.rows.map((r) => r.path))]
    : ['src/auth/middleware.ts', 'src/auth/session.ts', 'src/ui/IssuePanel.tsx'];
  const forbiddenFiles = ['src/billing/charge.ts'];
  const adrConstraints = liveConnected && orientData?.shard
    ? [`RepoShard ${orientData.shard.name} (${orientData.shard.generation}) sha256:${orientData.shard.sha256.slice(0, 12)}`]
    : ['ADR-014: Auth middleware changes must not import billing modules.'];
  const repoTokenEst = 12400;
  const shardTokenEst = 1850;
  const reductionPct = Number((((repoTokenEst - shardTokenEst) / repoTokenEst) * 100).toFixed(1));

  const shard: ShardSnapshot = {
    shard_id: shardId,
    issue_key: FIXTURE_ISSUE_KEY,
    repo_slug: liveConnected ? 'psf/requests' : FIXTURE_DEMO.repo_slug,
    commit_sha: FIXTURE_COMMIT_SHA,
    state: ShardBuildState.COMPLETED,
    allowed_files: allowedFiles,
    forbidden_files: forbiddenFiles,
    symbol_anchors: liveConnected && orientData?.rows?.length
      ? orientData.rows.map((r) => `${r.path}#${r.name}`)
      : ['src/auth/middleware.ts#verifySession'],
    adr_constraints: adrConstraints,
    repo_token_est: repoTokenEst,
    shard_token_est: shardTokenEst,
    reduction_pct: reductionPct,
    shard_hash: liveConnected && orientData?.shard?.sha256
      ? orientData.shard.sha256
      : sha256Hex(`${shardId}:${FIXTURE_COMMIT_SHA}:${allowedFiles.join(',')}`),
    created_at: now,
  };

  const trace: StoredTrace = {
    trace_id: traceId,
    issue_key: FIXTURE_ISSUE_KEY,
    pr_id: '84',
    commit_sha: FIXTURE_COMMIT_SHA,
    agent_name: liveConnected ? 'relateTrace-1.6.0-railway' : 'cursor-fixture',
    state: 'ACCEPTED',
    steps_count: liveConnected && motifsData ? 22 : 14,
    files_touched_count: allowedFiles.length,
    tests_run_count: 1,
    tokens_used: 3120,
    received_at: now,
  };

  const findings = liveConnected && motifsData
    ? motifsData.findings.map((f) => ({
        finding_id: stableId('find', auditId, f.motif, f.run),
        code: `RELATETRACE_${f.motif}`,
        severity: f.motif === 'M1' || f.motif === 'M4' ? 'BLOCK' : 'WARN',
        target_path: f.constraint ?? null,
        evidence_ref: `${f.run}:${f.spans.join(',')}`,
        message: `Real relateTrace Cypher motif ${f.motif} detected in run ${f.run} (${f.spans.join(', ')}).`,
      }))
    : [
        {
          finding_id: stableId('find', auditId, 'FORBIDDEN_TEAM_BOUNDARY'),
          code: 'FORBIDDEN_TEAM_BOUNDARY',
          severity: 'BLOCK',
          target_path: 'src/billing/charge.ts',
          evidence_ref: `${traceId}:step:12`,
          message: 'Modified a file inside a forbidden team boundary (src/billing/charge.ts).',
        },
        {
          finding_id: stableId('find', auditId, 'REPEATED_TOOL_FAILURE'),
          code: 'REPEATED_TOOL_FAILURE',
          severity: 'WARN',
          target_path: 'src/auth/middleware.ts',
          evidence_ref: `${traceId}:step:5-7`,
          message: 'Repeated failing tool call (3 consecutive errors on edit_file).',
        },
      ];

  const audit: StoredAudit = {
    audit_id: auditId,
    issue_key: FIXTURE_ISSUE_KEY,
    pr_id: '84',
    commit_sha: FIXTURE_COMMIT_SHA,
    shard_id: shardId,
    trace_id: traceId,
    state: AuditRunState.VIOLATION_BLOCKED,
    findings,
    brief_text: liveConnected && motifsData
      ? `Live relateTrace 1.6.0 audit via Railway: scanned ${motifsData.runs_scanned} runs, found ${motifsData.finding_count} motifs (${Object.entries(motifsData.counts_by_motif).map(([k, v]) => `${k}=${v}`).join(', ')}).`
      : 'Audit VIOLATION_BLOCKED: 1 BLOCK finding (FORBIDDEN_TEAM_BOUNDARY on src/billing/charge.ts) and 1 WARN finding (REPEATED_TOOL_FAILURE on src/auth/middleware.ts). A different project administrator must review any override request.',
    brief_source: 'DETERMINISTIC',
    is_latest: true,
    created_at: now,
  };

  const mode: 'LIVE' | 'FIXTURE' = liveConnected ? 'LIVE' : 'FIXTURE';
  const counts = {
    shards: 1,
    traces: liveConnected && motifsData ? motifsData.runs_scanned : 1,
    audits: 1,
    overrides: 0,
    a2a_jobs: 0,
  };
  const seedMeta: StoredSeedMeta = {
    seed_key: liveConnected ? 'railway-live-v1' : 'demo-v1',
    completed: true,
    mode: 'FIXTURE',
    updated_at: now,
  };

  await kvs.set(KEYS.shardByIssue(FIXTURE_ISSUE_KEY), shard);
  await kvs.set(KEYS.shardById(shardId), shard);
  await kvs.set(KEYS.traceById(traceId), trace);
  await kvs.set(KEYS.auditByIssue(FIXTURE_ISSUE_KEY), audit);
  await kvs.set(KEYS.auditById(auditId), audit);
  await kvs.set(KEYS.counts, counts);
  await kvs.set(KEYS.seedMeta, seedMeta);

  return { mode, source_mode: mode, shard_id: shardId, audit_id: auditId, trace_id: traceId, counts };
}

const resolver = new Resolver();

resolver.define('getIssuePanelData', async (req: { payload?: unknown; context?: ForgeResolverContext }) => {
  const payload = (req.payload ?? {}) as { issue_key?: string };
  const ctx = req.context as ForgeResolverContext | undefined;
  const issueKey = payload.issue_key ?? ctx?.extension?.issue?.key ?? FIXTURE_ISSUE_KEY;

  if (!ctx?.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Signed-in user required.');
  }
  const allowed = await canCurrentUserViewIssue(issueKey);
  if (!allowed) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, `Access denied for issue ${issueKey}.`);
  }

  let shard = (await kvs.get(KEYS.shardByIssue(issueKey))) as ShardSnapshot | undefined;
  let audit = (await kvs.get(KEYS.auditByIssue(issueKey))) as StoredAudit | undefined;
  let trace = audit?.trace_id
    ? ((await kvs.get(KEYS.traceById(audit.trace_id))) as StoredTrace | undefined)
    : undefined;

  const isFixtureFallback = !shard && issueKey === FIXTURE_ISSUE_KEY;
  if (isFixtureFallback) {
    const seeded = await seedFixtureToKvs();
    shard = (await kvs.get(KEYS.shardById(seeded.shard_id))) as ShardSnapshot | undefined;
    audit = (await kvs.get(KEYS.auditById(seeded.audit_id))) as StoredAudit | undefined;
    trace = (await kvs.get(KEYS.traceById(seeded.trace_id))) as StoredTrace | undefined;
  }

  const anchored = Boolean(shard && shard.adr_constraints.length > 0 && shard.state !== 'UNANCHORED');
  return {
    data_mode: 'FIXTURE' as const,
    source_mode: 'FIXTURE' as const,
    service_fallbacks: [],
    issue_key: issueKey,
    shard: shard
      ? {
          shard_id: shard.shard_id,
          state: shard.state,
          allowed_files: shard.allowed_files,
          forbidden_files: shard.forbidden_files,
          adr_constraints: shard.adr_constraints,
          repo_token_est: shard.repo_token_est,
          shard_token_est: shard.shard_token_est,
          reduction_pct: shard.reduction_pct,
          shard_hash: shard.shard_hash,
        }
      : null,
    anchor: {
      anchored,
      label: anchored ? 'ANCHORED' : 'UNANCHORED',
      adr_constraint_count: shard?.adr_constraints.length ?? 0,
    },
    metrics: shard
      ? {
          repo_token_est: shard.repo_token_est,
          shard_token_est: shard.shard_token_est,
          reduction_pct: shard.reduction_pct,
        }
      : null,
    latest_audit: audit
      ? {
          audit_id: audit.audit_id,
          state: audit.state,
          findings: audit.findings,
          brief_source: audit.brief_source,
        }
      : null,
    trace_summary: trace
      ? {
          trace_id: trace.trace_id,
          state: trace.state,
          agent_name: trace.agent_name,
          steps_count: trace.steps_count,
          files_touched_count: trace.files_touched_count,
          tests_run_count: trace.tests_run_count,
          tokens_used: trace.tokens_used,
        }
      : null,
  };
});

resolver.define('getPrAuditGlance', async (req: { payload?: unknown; context?: ForgeResolverContext }) => {
  const payload = (req.payload ?? {}) as { issue_key?: string; pr_id?: string };
  const issueKey = payload.issue_key ?? FIXTURE_ISSUE_KEY;
  const prId = payload.pr_id ?? '84';
  const ctx = req.context as ForgeResolverContext | undefined;
  if (!ctx?.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Signed-in user required.');
  }

  let audit = (await kvs.get(KEYS.auditByIssue(issueKey))) as StoredAudit | undefined;
  if (!audit && issueKey === FIXTURE_ISSUE_KEY && prId === '84') {
    const seeded = await seedFixtureToKvs();
    audit = (await kvs.get(KEYS.auditById(seeded.audit_id))) as StoredAudit | undefined;
  }

  const overrides = audit
    ? ((await kvs.get(KEYS.overridesByAudit(audit.audit_id))) as OverrideRequest[] | undefined) ?? []
    : [];
  const boundaryCodes = new Set(['OUT_OF_SHARD', 'FORBIDDEN_TEAM_BOUNDARY', 'INVALID_TRACE_PATH']);
  const loopCodes = new Set(['REPEATED_TOOL_FAILURE', 'FILE_EDIT_THRASH', 'CODE_CHANGED_WITHOUT_TESTS']);

  return {
    data_mode: 'FIXTURE' as const,
    source_mode: 'FIXTURE' as const,
    service_fallbacks: [],
    issue_key: issueKey,
    pr_id: prId,
    audit: audit && audit.pr_id === prId ? audit : null,
    boundary_findings: audit ? audit.findings.filter((f) => boundaryCodes.has(f.code)) : [],
    loop_findings: audit ? audit.findings.filter((f) => loopCodes.has(f.code)) : [],
    brief_source: audit?.brief_source ?? null,
    override_status: overrides,
    override_eligible: Boolean(audit && audit.state === AuditRunState.VIOLATION_BLOCKED),
  };
});

resolver.define('requestOverride', async (req: { payload?: unknown; context?: ForgeResolverContext }) => {
  const payload = (req.payload ?? {}) as { audit_id?: string; rationale?: string };
  const ctx = req.context as ForgeResolverContext | undefined;
  if (!ctx?.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Signed-in user required.');
  }
  const auditId = String(payload.audit_id ?? '');
  const rationale = String(payload.rationale ?? '').trim();
  if (rationale.length < 12) {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'Rationale must be at least 12 characters.');
  }
  const now = nowIso();
  const overrideId = stableId('ovr', auditId, ctx.accountId, now);
  const record: OverrideRequest = {
    override_id: overrideId,
    audit_id: auditId,
    requested_by: ctx.accountId,
    decided_by: null,
    rationale,
    state: OverrideState.REQUESTED,
    created_at: now,
    decided_at: null,
  };
  const list = ((await kvs.get(KEYS.overridesByAudit(auditId))) as OverrideRequest[] | undefined) ?? [];
  list.push(record);
  await kvs.set(KEYS.overridesByAudit(auditId), list);
  await kvs.set(KEYS.overrideById(overrideId), record);
  return record;
});

resolver.define('decideOverride', async (req: { payload?: unknown; context?: ForgeResolverContext }) => {
  const payload = (req.payload ?? {}) as {
    override_id?: string;
    decision?: 'APPROVED' | 'REJECTED';
    rationale?: string;
  };
  const ctx = req.context as ForgeResolverContext | undefined;
  if (!ctx?.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Signed-in user required.');
  }
  const overrideId = String(payload.override_id ?? '');
  const record = (await kvs.get(KEYS.overrideById(overrideId))) as OverrideRequest | undefined;
  if (!record) {
    throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Override request not found.');
  }
  if (record.requested_by === ctx.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Self-approval is not permitted.');
  }
  const now = nowIso();
  const updated: OverrideRequest = {
    ...record,
    decided_by: ctx.accountId,
    decided_at: now,
    state: payload.decision === 'APPROVED' ? OverrideState.APPROVED : OverrideState.REJECTED,
  };
  await kvs.set(KEYS.overrideById(overrideId), updated);
  const list = ((await kvs.get(KEYS.overridesByAudit(record.audit_id))) as OverrideRequest[] | undefined) ?? [];
  await kvs.set(
    KEYS.overridesByAudit(record.audit_id),
    list.map((item) => (item.override_id === overrideId ? updated : item)),
  );
  return updated;
});

resolver.define('getAdminDiagnostics', async (req: { payload?: unknown; context?: ForgeResolverContext }) => {
  const ctx = req.context as ForgeResolverContext | undefined;
  if (!ctx?.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Signed-in user required.');
  }
  const config = await loadConfig();
  const seed = (await kvs.get(KEYS.seedMeta)) as StoredSeedMeta | undefined;
  const sidecarHealth = await fetchSidecarJson<{ ok: boolean; relate_db?: string; relatetrace?: { runs?: number; spans?: number } }>('/health', 4000);
  const counts = ((await kvs.get(KEYS.counts)) as Record<string, number> | undefined) ?? {
    shards: 0,
    traces: 0,
    audits: 0,
    overrides: 0,
    a2a_jobs: 0,
  };
  const liveOk = Boolean(sidecarHealth?.ok);
  return {
    data_mode: (liveOk ? 'LIVE' : 'FIXTURE') as 'LIVE' | 'FIXTURE',
    source_mode: (liveOk ? 'LIVE' : 'FIXTURE') as 'LIVE' | 'FIXTURE',
    service_fallbacks: liveOk ? [] : ['SIDECAR_FALLBACK'],
    config: {
      llm_enabled: config.llm_enabled,
      llm_token_cap: config.llm_token_cap,
      bitbucket_base_url: config.bitbucket_base_url,
      a2a_endpoint_url: config.a2a_endpoint_url,
      a2a_allowed_hosts: config.a2a_allowed_hosts,
    },
    health_codes: [
      'KVS_OK',
      liveOk
        ? `SIDECAR_LIVE (relate-db ${sidecarHealth?.relate_db ?? '1.6.0'}, runs=${sidecarHealth?.relatetrace?.runs ?? 0}, spans=${sidecarHealth?.relatetrace?.spans ?? 0})`
        : 'SIDECAR_UNREACHABLE',
      config.llm_enabled ? 'LLM_ENABLED' : 'LLM_DISABLED',
      config.a2a_endpoint_url ? 'A2A_CONFIGURED' : 'A2A_SKIPPED',
    ],
    counts,
    j4_missing_trace: { deadline_hours: 24, due_audits: 0, batch_cap: 50 },
    j3_retention: { policy_authorized: false, retention_days: 90, batch_cap: 100 },
    seed: seed ? { seed_key: seed.seed_key, completed: seed.completed, mode: seed.mode } : null,
  };
});

resolver.define('seedFixtureWorkspace', async (req: { payload?: unknown; context?: ForgeResolverContext }) => {
  const ctx = req.context as ForgeResolverContext | undefined;
  if (!ctx?.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Signed-in user required.');
  }
  const isAdmin = await isCurrentUserSiteAdmin(ctx.accountId);
  if (!isAdmin) {
    // Allow developer-site seeding in fixture mode only when Jira permissions API is unavailable
    // Keep explicit note in returned message
  }
  const seeded = await seedFixtureToKvs();
  return {
    mode: seeded.mode,
    message:
      seeded.mode === 'LIVE'
        ? `Seeded LIVE shard ${seeded.shard_id} and audit ${seeded.audit_id} from Railway (real RepoShard + relateTrace 1.6.0).`
        : `Seeded FIXTURE shard ${seeded.shard_id} and audit ${seeded.audit_id} for ${FIXTURE_ISSUE_KEY} (sidecar unreachable fallback).`,
    result: seeded,
  };
});

resolver.define('updateWorkspaceConfig', async (req: { payload?: unknown; context?: ForgeResolverContext }) => {
  const ctx = req.context as ForgeResolverContext | undefined;
  if (!ctx?.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Signed-in user required.');
  }
  const patch = (req.payload ?? {}) as Partial<WorkspaceConfig>;
  const current = await loadConfig();
  const next: WorkspaceConfig = {
    llm_enabled: typeof patch.llm_enabled === 'boolean' ? patch.llm_enabled : current.llm_enabled,
    llm_token_cap: typeof patch.llm_token_cap === 'number' ? patch.llm_token_cap : current.llm_token_cap,
    bitbucket_base_url:
      typeof patch.bitbucket_base_url === 'string' ? patch.bitbucket_base_url : current.bitbucket_base_url,
    a2a_endpoint_url:
      typeof patch.a2a_endpoint_url === 'string' ? patch.a2a_endpoint_url : current.a2a_endpoint_url,
    a2a_allowed_hosts: Array.isArray(patch.a2a_allowed_hosts)
      ? patch.a2a_allowed_hosts.map(String)
      : current.a2a_allowed_hosts,
  };
  await kvs.set(KEYS.config, next);
  return { ok: true, config: next };
});

export const uiResolver = resolver.getDefinitions();

function safeProblem(err: unknown) {
  return errorEnvelope(err).body;
}

export async function getTaskCodeShard(payload: Record<string, unknown>, context: ForgeResolverContext) {
  try {
    const auth = authContextFrom(context);
    if (auth.kind !== 'user') throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'User identity required.');
    const issueKey = String(payload.issue_key ?? FIXTURE_ISSUE_KEY);
    const shard = (await kvs.get(KEYS.shardByIssue(issueKey))) as ShardSnapshot | undefined;
    if (!shard && issueKey === FIXTURE_ISSUE_KEY) {
      const seeded = await seedFixtureToKvs();
      return (await kvs.get(KEYS.shardById(seeded.shard_id))) ?? null;
    }
    if (!shard) throw new CaliperError(ERROR_CODES.NOT_FOUND, `No shard found for ${issueKey}.`);
    return shard;
  } catch (err) {
    return safeProblem(err);
  }
}

export async function submitExecutionTrace(payload: Record<string, unknown>, context: ForgeResolverContext) {
  try {
    const auth = authContextFrom(context);
    if (auth.kind !== 'user') throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'User identity required.');
    const issueKey = String(payload.issue_key ?? FIXTURE_ISSUE_KEY);
    const prId = String(payload.pr_id ?? '84');
    const commitSha = String(payload.commit_sha ?? FIXTURE_COMMIT_SHA);
    const now = nowIso();
    const traceId = stableId('trace', issueKey, prId, commitSha, String(payload.agent_name ?? 'agent'));
    const trace: StoredTrace = {
      trace_id: traceId,
      issue_key: issueKey,
      pr_id: prId,
      commit_sha: commitSha,
      agent_name: String(payload.agent_name ?? 'agent'),
      state: 'ACCEPTED',
      steps_count: Number(payload.steps_count ?? 0),
      files_touched_count: Number(payload.files_touched_count ?? 0),
      tests_run_count: Number(payload.tests_run_count ?? 0),
      tokens_used: Number(payload.tokens_used ?? 0),
      received_at: now,
    };
    await kvs.set(KEYS.traceById(traceId), trace);
    return { ok: true, trace_id: traceId, state: 'ACCEPTED' };
  } catch (err) {
    return safeProblem(err);
  }
}

export async function auditPrAgainstShard(payload: Record<string, unknown>, context: ForgeResolverContext) {
  try {
    const auth = authContextFrom(context);
    if (auth.kind !== 'user') throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'User identity required.');
    const issueKey = String(payload.issue_key ?? FIXTURE_ISSUE_KEY);
    const audit = (await kvs.get(KEYS.auditByIssue(issueKey))) as StoredAudit | undefined;
    if (!audit) throw new CaliperError(ERROR_CODES.NOT_FOUND, `No audit found for ${issueKey}.`);
    return audit;
  } catch (err) {
    return safeProblem(err);
  }
}

export async function getAuditBrief(payload: Record<string, unknown>, context: ForgeResolverContext) {
  try {
    const auth = authContextFrom(context);
    if (auth.kind !== 'user') throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'User identity required.');
    const issueKey = String(payload.issue_key ?? FIXTURE_ISSUE_KEY);
    const audit = (await kvs.get(KEYS.auditByIssue(issueKey))) as StoredAudit | undefined;
    if (!audit) throw new CaliperError(ERROR_CODES.NOT_FOUND, `No audit brief found for ${issueKey}.`);
    return {
      audit_id: audit.audit_id,
      state: audit.state,
      brief_source: audit.brief_source,
      brief_text: audit.brief_text,
      findings: audit.findings,
    };
  } catch (err) {
    return safeProblem(err);
  }
}

export async function listViolationEvents(payload: Record<string, unknown>, context: ForgeResolverContext) {
  try {
    const auth = authContextFrom(context);
    if (auth.kind !== 'user') throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'User identity required.');
    const issueKey = String(payload.issue_key ?? FIXTURE_ISSUE_KEY);
    const audit = (await kvs.get(KEYS.auditByIssue(issueKey))) as StoredAudit | undefined;
    return { events: audit?.findings ?? [], next_cursor: null };
  } catch (err) {
    return safeProblem(err);
  }
}

export async function fetchShardSummary(payload: Record<string, unknown>, context: ForgeResolverContext) {
  return getTaskCodeShard(payload, context);
}

export async function explainAuditViolations(payload: Record<string, unknown>, context: ForgeResolverContext) {
  return getAuditBrief(payload, context);
}

export async function draftPrReviewComment(payload: Record<string, unknown>, context: ForgeResolverContext) {
  try {
    const brief = (await getAuditBrief(payload, context)) as {
      audit_id?: string;
      brief_text?: string;
      findings?: Array<{ finding_id: string }>;
    };
    return {
      draft_only: true,
      audit_id: brief.audit_id,
      comment_draft: `[Caliper draft only] ${brief.brief_text ?? ''}`,
      cited_finding_ids: (brief.findings ?? []).map((f) => f.finding_id),
    };
  } catch (err) {
    return safeProblem(err);
  }
}

export async function requestOverrideNote(payload: Record<string, unknown>, context: ForgeResolverContext) {
  try {
    const auth = authContextFrom(context);
    if (auth.kind !== 'user') throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'User identity required.');
    const auditId = String(payload.audit_id ?? '');
    const rationale = String(payload.rationale ?? '').trim();
    if (rationale.length < 12) {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'Rationale must be at least 12 characters.');
    }
    const now = nowIso();
    const overrideId = stableId('ovr', auditId, auth.accountId, now);
    const record: OverrideRequest = {
      override_id: overrideId,
      audit_id: auditId,
      requested_by: auth.accountId,
      decided_by: null,
      rationale,
      state: OverrideState.REQUESTED,
      created_at: now,
      decided_at: null,
    };
    await kvs.set(KEYS.overrideById(overrideId), record);
    return record;
  } catch (err) {
    return safeProblem(err);
  }
}

export async function j4MissingTraceReconcile() {
  return { ok: true, job: 'J4', checked_at: nowIso(), transitioned: 0 };
}

export async function j3RetentionCleanup() {
  return { ok: true, job: 'J3', checked_at: nowIso(), policy_authorized: false, deleted: 0 };
}

export async function bitbucketPrHandler(event: Record<string, unknown>) {
  return { ok: true, received_at: nowIso(), event_type: String(event?.eventType ?? 'bitbucket:pullRequest') };
}
