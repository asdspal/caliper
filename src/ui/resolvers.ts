import type { Repositories } from '../storage/repositories.ts';
import { toPublicAudit } from '../storage/repositories.ts';
import type { AuditFinding, AuditRun, AuthContext, OverrideRequest, ShardSnapshot } from '../shared/types.ts';
import type { DataMode } from '../shared/enums.ts';
import { AuditRunState, OverrideState } from '../shared/enums.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { nowIso } from '../shared/canonical.ts';
import { assertAsUserAccess, assertSiteAdmin } from '../mcp/authGuard.ts';
import type { AuthGuardDeps } from '../mcp/authGuard.ts';
import { getWorkspaceConfig, updateWorkspaceConfig as persistWorkspaceConfig, CALIPER_CAPS } from '../config/workspaceConfig.ts';
import type { WorkspaceConfig } from '../shared/types.ts';
import { seedDemoWorkspace } from '../fixtures/seedDemoData.ts';
import { requestOverride as requestOverrideService, decideOverride as decideOverrideService } from '../audit/overrideService.ts';

export interface UiResolverDeps {
  repos: Repositories;
  auth?: AuthGuardDeps;
  dataMode?: DataMode;
  sourceMode?: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  serviceFallbacks?: string[];
  now?: string;
  retentionPolicyAuthorized?: boolean;
}

function modeOf(deps: UiResolverDeps): { data_mode: DataMode; source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK'; service_fallbacks: string[] } {
  const dataMode = deps.dataMode ?? 'FIXTURE';
  return {
    data_mode: dataMode,
    source_mode: deps.sourceMode ?? (dataMode === 'FIXTURE' ? 'FIXTURE' : 'LIVE'),
    service_fallbacks: [...(deps.serviceFallbacks ?? [])],
  };
}

function requireInputString(value: unknown, name: string, max = 128): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, `${name} must be a non-empty string up to ${max} characters.`);
  }
  return value;
}

export async function getIssuePanelData(
  args: unknown,
  ctx: AuthContext,
  deps: UiResolverDeps,
): Promise<{
  data_mode: DataMode;
  source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  service_fallbacks: string[];
  issue_key: string;
  shard: ShardSnapshot | null;
  anchor: { anchored: boolean; label: 'ANCHORED' | 'UNANCHORED'; adr_constraint_count: number };
  metrics: { repo_token_est: number; shard_token_est: number; reduction_pct: number } | null;
  latest_audit: AuditRun | null;
  trace_summary: {
    trace_id: string;
    state: string;
    agent_name: string;
    steps_count: number;
    files_touched_count: number;
    tests_run_count: number;
    tokens_used: number;
  } | null;
}> {
  const input = (args ?? {}) as Record<string, unknown>;
  const issueKey = requireInputString(input.issue_key, 'issue_key', 64);
  await assertAsUserAccess(ctx, issueKey, deps.auth);
  const commitSha = typeof input.commit_sha === 'string' ? input.commit_sha : undefined;
  let shard = commitSha
    ? deps.repos.listShardsForIssue(issueKey).find((s) => s.commit_sha === commitSha) ?? null
    : deps.repos.getLatestShardForIssue(issueKey);
  if (shard) shard = (await deps.repos.getShardById(shard.shard_id)) ?? shard;
  const auditRow =
    typeof input.pr_id === 'string' && input.pr_id.length > 0
      ? deps.repos.getLatestAudit(issueKey, input.pr_id)
      : deps.repos.getLatestAuditForIssue(issueKey);
  let latestAudit: AuditRun | null = null;
  if (auditRow) {
    latestAudit = toPublicAudit(auditRow);
  }
  let traceSummary = null;
  if (latestAudit?.trace_id) {
    const trace = deps.repos.getTraceById(latestAudit.trace_id);
    if (trace) {
      traceSummary = {
        trace_id: trace.trace_id,
        state: trace.state,
        agent_name: trace.agent_name,
        steps_count: trace.steps.length,
        files_touched_count: trace.files_touched.length,
        tests_run_count: trace.tests_run.length,
        tokens_used: trace.tokens_used,
      };
    }
  }
  const anchored = Boolean(shard && shard.adr_constraints.length > 0 && shard.state !== 'UNANCHORED');
  return {
    ...modeOf(deps),
    issue_key: issueKey,
    shard,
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
    latest_audit: latestAudit,
    trace_summary: traceSummary,
  };
}

const BOUNDARY_CODES = new Set(['OUT_OF_SHARD', 'FORBIDDEN_TEAM_BOUNDARY', 'INVALID_TRACE_PATH']);
const LOOP_CODES = new Set(['REPEATED_TOOL_FAILURE', 'FILE_EDIT_THRASH', 'CODE_CHANGED_WITHOUT_TESTS']);

export async function getPrAuditGlance(
  args: unknown,
  ctx: AuthContext,
  deps: UiResolverDeps,
): Promise<{
  data_mode: DataMode;
  source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  service_fallbacks: string[];
  issue_key: string;
  pr_id: string;
  audit: AuditRun | null;
  boundary_findings: AuditFinding[];
  loop_findings: AuditFinding[];
  brief_source: string | null;
  override_status: OverrideRequest[];
  override_eligible: boolean;
}> {
  const input = (args ?? {}) as Record<string, unknown>;
  const issueKey = requireInputString(input.issue_key, 'issue_key', 64);
  const prId = requireInputString(input.pr_id, 'pr_id', 64);
  await assertAsUserAccess(ctx, issueKey, deps.auth);
  const row = deps.repos.getLatestAudit(issueKey, prId);
  if (!row) {
    return {
      ...modeOf(deps),
      issue_key: issueKey,
      pr_id: prId,
      audit: null,
      boundary_findings: [],
      loop_findings: [],
      brief_source: null,
      override_status: [],
      override_eligible: false,
    };
  }
  const audit = toPublicAudit(row);
  const overrides = deps.repos.listOverridesForAudit(audit.audit_id);
  return {
    ...modeOf(deps),
    issue_key: issueKey,
    pr_id: prId,
    audit,
    boundary_findings: audit.findings.filter((f) => BOUNDARY_CODES.has(f.code)),
    loop_findings: audit.findings.filter((f) => LOOP_CODES.has(f.code)),
    brief_source: audit.brief_source,
    override_status: overrides,
    override_eligible: audit.state === AuditRunState.VIOLATION_BLOCKED,
  };
}

export async function requestOverride(
  args: unknown,
  ctx: AuthContext,
  deps: UiResolverDeps,
): Promise<{ override: OverrideRequest; pending: true }> {
  const input = (args ?? {}) as Record<string, unknown>;
  const auditId = requireInputString(input.audit_id, 'audit_id', 128);
  const rationale = typeof input.rationale === 'string' ? input.rationale : '';
  const audit = deps.repos.getAuditById(auditId);
  if (!audit) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Audit not found.');
  await assertAsUserAccess(ctx, audit.issue_key, deps.auth);
  const override = requestOverrideService(deps.repos, {
    auditId,
    actor: ctx,
    rationale,
    now: deps.now ?? nowIso(),
  });
  return { override, pending: true };
}

export async function decideOverride(
  args: unknown,
  ctx: AuthContext,
  deps: UiResolverDeps,
): Promise<{ audit: AuditRun; override_id: string; decision: 'APPROVED' | 'REJECTED' }> {
  const input = (args ?? {}) as Record<string, unknown>;
  const overrideId = requireInputString(input.override_id, 'override_id', 128);
  const decision = input.decision;
  if (decision !== 'APPROVED' && decision !== 'REJECTED') {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'decision must be APPROVED or REJECTED.');
  }
  const rationale = typeof input.rationale === 'string' ? input.rationale : '';
  const override = deps.repos.getOverrideById(overrideId);
  if (!override) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Override request not found.');
  const audit = deps.repos.getAuditById(override.audit_id);
  if (!audit) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Audit not found.');
  await assertAsUserAccess(ctx, audit.issue_key, deps.auth);
  const adminCheck = deps.auth?.isProjectAdmin
    ? (actor: AuthContext, issueKey: string) =>
        actor.kind === 'user' && deps.auth?.isProjectAdmin
          ? deps.auth.isProjectAdmin(actor.accountId, issueKey)
          : false
    : (actor: AuthContext, issueKey: string) => {
        if (actor.kind === 'user' && actor.isSiteAdmin === true) return true;
        void issueKey;
        return false;
      };
  const result = await decideOverrideService(deps.repos, {
    overrideId,
    decision,
    actor: ctx,
    rationale,
    now: deps.now ?? nowIso(),
    canAdministerProject: adminCheck,
  });
  return { audit: result, override_id: overrideId, decision };
}

export async function getAdminDiagnostics(
  args: unknown,
  ctx: AuthContext,
  deps: UiResolverDeps,
): Promise<{
  data_mode: DataMode;
  source_mode: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  service_fallbacks: string[];
  config: WorkspaceConfig;
  health_codes: string[];
  counts: Record<string, number>;
  j4_missing_trace: { deadline_hours: number; due_audits: number; batch_cap: number };
  j3_retention: { policy_authorized: boolean; retention_days: number; batch_cap: number };
  seed: { seed_key: string; completed: boolean; mode: string } | null;
}> {
  void args;
  await assertSiteAdmin(ctx, deps.auth);
  const now = deps.now ?? nowIso();
  const deadlineHours = CALIPER_CAPS.missing_trace_deadline_hours;
  let due = 0;
  for (const state of [AuditRunState.PENDING, AuditRunState.EVALUATING]) {
    for (const audit of deps.repos.listAuditsByState(state, 100)) {
      if (audit.trace_id) continue;
      const deadline = new Date(audit.created_at).getTime() + deadlineHours * 3600 * 1000;
      if (new Date(now).getTime() >= deadline) due += 1;
    }
  }
  const seed = deps.repos.getSeedMeta('caliper-demo-v1');
  const config = getWorkspaceConfig(deps.repos);
  return {
    ...modeOf(deps),
    config,
    health_codes: ['SQL_READ_OK', config.a2a_endpoint_url ? 'A2A_CONFIGURED' : 'A2A_SKIPPED_DEFAULT', config.llm_enabled ? 'LLM_ENABLED' : 'LLM_DISABLED_DEFAULT'],
    counts: {
      shards: deps.repos.countRows('shards'),
      traces: deps.repos.countRows('traces'),
      audits: deps.repos.countRows('audit_runs'),
      overrides: deps.repos.countRows('overrides'),
      a2a_jobs: deps.repos.countRows('a2a_jobs'),
    },
    j4_missing_trace: { deadline_hours: deadlineHours, due_audits: due, batch_cap: 100 },
    j3_retention: {
      policy_authorized: deps.retentionPolicyAuthorized === true,
      retention_days: deps.repos.retentionDays,
      batch_cap: 100,
    },
    seed: seed
      ? { seed_key: seed.seed_key, completed: seed.completed, mode: seed.mode }
      : null,
  };
}

export async function updateWorkspaceConfig(
  args: unknown,
  ctx: AuthContext,
  deps: UiResolverDeps,
): Promise<{ config: WorkspaceConfig }> {
  await assertSiteAdmin(ctx, deps.auth);
  const config = persistWorkspaceConfig(deps.repos, args, ctx, deps.now ?? nowIso());
  return { config };
}

export async function seedFixtureWorkspace(
  args: unknown,
  ctx: AuthContext,
  deps: UiResolverDeps,
): Promise<{ mode: DataMode; result: Awaited<ReturnType<typeof seedDemoWorkspace>> }> {
  void args;
  await assertSiteAdmin(ctx, deps.auth);
  const result = await seedDemoWorkspace(deps.repos, { now: deps.now ?? nowIso() });
  return { mode: result.mode, result };
}

export const uiResolvers = {
  getIssuePanelData,
  getPrAuditGlance,
  requestOverride,
  decideOverride,
  getAdminDiagnostics,
  updateWorkspaceConfig,
  seedFixtureWorkspace,
} as const;

export type UiResolverName = keyof typeof uiResolvers;

export function createUiResolverHandlers(deps: UiResolverDeps): Record<
  UiResolverName,
  (args: unknown, ctx: AuthContext) => Promise<unknown>
> {
  const map = {} as Record<UiResolverName, (args: unknown, ctx: AuthContext) => Promise<unknown>>;
  for (const name of Object.keys(uiResolvers) as UiResolverName[]) {
    map[name] = (args, ctx) => uiResolvers[name](args, ctx, deps);
  }
  return map;
}
