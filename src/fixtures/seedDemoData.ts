import type { Repositories } from '../storage/repositories.ts';
import type {
  AuditRun,
  OrgContextBundle,
  RepoFile,
  ShardSnapshot,
  TracePayload,
  WorkspaceConfig,
} from '../shared/types.ts';
import { DataMode, ShardBuildState, TraceRunState } from '../shared/enums.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { canonicalJson, nowIso, sha256Hex, stableId } from '../shared/canonical.ts';
import { buildDependencyGraph } from '../reposhard/graphBuilder.ts';
import { sliceShard } from '../reposhard/slicer.ts';
import { normalizeTraceDetailed } from '../relatetrace/normalizer.ts';
import { createAuditIfAbsent, finalizeAudit } from '../audit/auditService.ts';
import { DEFAULT_WORKSPACE_CONFIG } from '../config/workspaceConfig.ts';
import sampleRepoJson from '../../tests/fixtures/sample_repo.json' with { type: 'json' };
import sampleTracesJson from '../../tests/fixtures/sample_traces.json' with { type: 'json' };

export const SEED_KEY = 'caliper-demo-v1';
export const SEED_VERSION = '1';

export interface FixtureDemoData {
  repo_slug: string;
  issue_key: string;
  commit_sha: string;
  org_context: OrgContextBundle;
  issue: { summary: string; description: string; components: string[] };
  files: RepoFile[];
  pr_diff: { pr_id: string; title: string; diff: string };
}

export const FIXTURE_DEMO: FixtureDemoData = sampleRepoJson as unknown as FixtureDemoData;
export const FIXTURE_TRACES = sampleTracesJson as unknown as Record<string, unknown>;
export const FIXTURE_ISSUE_KEY = FIXTURE_DEMO.issue_key;
export const FIXTURE_REPO_SLUG = FIXTURE_DEMO.repo_slug;
export const FIXTURE_COMMIT_SHA = FIXTURE_DEMO.commit_sha;
export const FIXTURE_PR_ID = FIXTURE_DEMO.pr_diff.pr_id;
export const FIXTURE_COMMIT_TIMESTAMP_MS = 1766361600000;

export interface SeedResult {
  mode: DataMode;
  seed_key: string;
  seed_version: string;
  reused: boolean;
  shard_id: string;
  audit_id: string;
  counts: {
    shards: number;
    traces: number;
    audits: number;
    overrides: number;
    a2a_jobs: number;
    workspace_config: number;
    seed_meta: number;
  };
  shard: ShardSnapshot;
  audit: AuditRun;
}

export async function seedDemoWorkspace(
  repos: Repositories,
  options: { now?: string; failAt?: 'shard' | 'trace' | 'audit' | 'seed_meta' } = {},
): Promise<SeedResult> {
  const now = options.now ?? nowIso();
  const prior = repos.getSeedMeta(SEED_KEY);
  const reused = Boolean(prior?.completed && prior.seed_version === SEED_VERSION);

  repos.upsertSeedMeta({
    seed_key: SEED_KEY,
    seed_version: SEED_VERSION,
    mode: DataMode.FIXTURE,
    completed: false,
    updated_at: now,
  });

  if (!repos.getWorkspaceConfigRow()) {
    repos.upsertWorkspaceConfig(DEFAULT_WORKSPACE_CONFIG as WorkspaceConfig, 'fixture-seed', now);
  }

  const graph = buildDependencyGraph(FIXTURE_DEMO.files, {
    repo_slug: FIXTURE_REPO_SLUG,
    issue_key: FIXTURE_ISSUE_KEY,
    commit_sha: FIXTURE_COMMIT_SHA,
    issue_metadata: FIXTURE_DEMO.issue,
  });
  const shard = sliceShard(graph, FIXTURE_DEMO.org_context, 12000, { now });
  await repos.saveShard(shard, {
    data_mode: DataMode.FIXTURE,
    source_mode: FIXTURE_DEMO.org_context.source_mode,
    expires_at: repos.expiryFrom(now),
  });
  if (options.failAt === 'shard') {
    throw new CaliperError(ERROR_CODES.STORAGE_ERROR, 'Injected fixture seed failure at shard step.');
  }

  const traceNames = ['passing', 'violation', 'loop', 'late_clean_followup', 'malformed'] as const;
  const traces = new Map<string, TracePayload>();
  for (const name of traceNames) {
    const raw = FIXTURE_TRACES[name];
    if (raw === undefined) continue;
    const normalized = normalizeTraceDetailed(raw, { now });
    traces.set(name, normalized.trace);
    if (normalized.trace.issue_key && normalized.trace.pr_id && normalized.trace.commit_sha) {
      repos.insertTraceIfAbsent(normalized.trace, {
        data_mode: DataMode.FIXTURE,
        expires_at: repos.expiryFrom(now),
      });
    }
  }
  if (options.failAt === 'trace') {
    throw new CaliperError(ERROR_CODES.STORAGE_ERROR, 'Injected fixture seed failure at trace step.');
  }

  const violationTrace = traces.get('violation') ?? null;
  const pendingAudit = createAuditIfAbsent(repos, {
    issue_key: FIXTURE_ISSUE_KEY,
    pr_id: FIXTURE_PR_ID,
    commit_sha: FIXTURE_COMMIT_SHA,
    shard_id: shard.shard_id,
    commit_timestamp_ms: FIXTURE_COMMIT_TIMESTAMP_MS,
    commit_timestamp_source: 'FIXTURE',
    data_mode: DataMode.FIXTURE,
    now,
  });
  if (options.failAt === 'audit') {
    throw new CaliperError(ERROR_CODES.STORAGE_ERROR, 'Injected fixture seed failure at audit step.');
  }
  const audit = await finalizeAudit(repos, pendingAudit.audit_id, {
    shard,
    trace: violationTrace,
    now,
    deadlineHours: 24,
  });

  const skippedJobId = stableId('a2a', 'fixture', 'skipped', FIXTURE_ISSUE_KEY, FIXTURE_COMMIT_SHA);
  if (!repos.getA2AJob(skippedJobId)) {
    repos.insertA2AJob({
      job_id: skippedJobId,
      audit_id: audit.audit_id,
      endpoint_host: null,
      state: 'SKIPPED',
      request_digest: sha256Hex(canonicalJson({ issue_key: FIXTURE_ISSUE_KEY, audit_id: audit.audit_id })),
      response_digest: null,
      error_code: null,
      created_at: now,
      updated_at: now,
      expires_at: repos.expiryFrom(now),
      data_mode: DataMode.FIXTURE,
    });
  }

  if (options.failAt === 'seed_meta') {
    throw new CaliperError(ERROR_CODES.STORAGE_ERROR, 'Injected fixture seed failure before completion marker.');
  }

  repos.upsertSeedMeta({
    seed_key: SEED_KEY,
    seed_version: SEED_VERSION,
    mode: DataMode.FIXTURE,
    completed: true,
    updated_at: now,
  });

  const publicAudit: AuditRun = {
    audit_id: audit.audit_id,
    issue_key: audit.issue_key,
    pr_id: audit.pr_id,
    commit_sha: audit.commit_sha,
    shard_id: audit.shard_id,
    trace_id: audit.trace_id,
    state: audit.state,
    findings: audit.findings,
    brief_text: audit.brief_text,
    brief_source: audit.brief_source,
    is_latest: audit.is_latest,
    created_at: audit.created_at,
    superseded_by_audit_id: audit.superseded_by_audit_id,
  };

  return {
    mode: DataMode.FIXTURE,
    seed_key: SEED_KEY,
    seed_version: SEED_VERSION,
    reused,
    shard_id: shard.shard_id,
    audit_id: audit.audit_id,
    counts: {
      shards: repos.countRows('shards'),
      traces: repos.countRows('traces'),
      audits: repos.countRows('audit_runs'),
      overrides: repos.countRows('overrides'),
      a2a_jobs: repos.countRows('a2a_jobs'),
      workspace_config: repos.countRows('workspace_config'),
      seed_meta: repos.countRows('seed_meta'),
    },
    shard,
    audit: publicAudit,
  };
}

export function fixtureShardSnapshot(): ShardSnapshot {
  const graph = buildDependencyGraph(FIXTURE_DEMO.files, {
    repo_slug: FIXTURE_REPO_SLUG,
    issue_key: FIXTURE_ISSUE_KEY,
    commit_sha: FIXTURE_COMMIT_SHA,
    issue_metadata: FIXTURE_DEMO.issue,
  });
  return sliceShard(graph, FIXTURE_DEMO.org_context, 12000, { now: nowIso() });
}

export function fixtureTrace(name: keyof typeof FIXTURE_TRACES): TracePayload {
  return normalizeTraceDetailed(FIXTURE_TRACES[name]).trace;
}

export const FIXTURE_SHARD_STATE = ShardBuildState.COMPLETED;
export const FIXTURE_TRACE_STATE = TraceRunState.ACCEPTED;
