import type { Repositories } from '../storage/repositories.ts';
import type { AuthContext, OrgContextBundle, RepoFile, ShardSnapshot } from '../shared/types.ts';
import type { DataMode } from '../shared/enums.ts';
import { ShardBuildState } from '../shared/enums.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { canonicalJson, nowIso, sha256Hex, stableId } from '../shared/canonical.ts';
import { CALIPER_CAPS } from '../config/workspaceConfig.ts';
import { buildDependencyGraph } from './graphBuilder.ts';
import { sliceShard } from './slicer.ts';
import { FIXTURE_DEMO, FIXTURE_ISSUE_KEY, FIXTURE_REPO_SLUG } from '../fixtures/seedDemoData.ts';
import { resolveOrgContext } from '../twg/contextResolver.ts';
import type { ResolveContextDeps } from '../twg/contextResolver.ts';

export interface ShardServiceDeps {
  repos: Repositories;
  dataMode?: DataMode;
  now?: string;
  budgetTokens?: number;
  repoSlug?: string;
  fixture?: {
    orgContext?: OrgContextBundle;
    files?: RepoFile[];
    issueMetadata?: { summary?: string; description?: string; components?: string[] };
    repoSlug?: string;
  };
  contextDeps?: ResolveContextDeps;
  resolveOrgContext?: (issueKey: string, authCtx: AuthContext) => Promise<OrgContextBundle>;
  resolveRepoFiles?: (issueKey: string, commitSha: string, authCtx: AuthContext) => Promise<RepoFile[]>;
  resolveIssueMetadata?: (issueKey: string, authCtx: AuthContext) => Promise<{
    summary?: string;
    description?: string;
    components?: string[];
  }>;
}

function emptyOrgContext(issueKey: string, sourceMode: OrgContextBundle['source_mode']): OrgContextBundle {
  return {
    issue_key: issueKey,
    issue_ari: `ari:cloud:jira:unknown:issue/${issueKey}`,
    adr_aris: [],
    adr_constraints: [],
    owning_team_id: null,
    forbidden_team_paths: [],
    goal_aris: [],
    anchored: false,
    source_mode: sourceMode,
  };
}

function failedSnapshot(
  issueKey: string,
  repoSlug: string,
  commitSha: string,
  now: string,
  orgCtx: OrgContextBundle,
): ShardSnapshot {
  const hashInput = {
    issue_key: issueKey,
    repo_slug: repoSlug,
    commit_sha: commitSha,
    state: ShardBuildState.FAILED,
    allowed_files: [],
    forbidden_files: [],
    symbol_anchors: [],
    adr_constraints: orgCtx.adr_constraints,
    repo_token_est: 0,
    shard_token_est: 0,
    reduction_pct: 0,
  };
  const shardHash = sha256Hex(canonicalJson(hashInput));
  return {
    shard_id: stableId('shard', issueKey, repoSlug, commitSha, shardHash),
    issue_key: issueKey,
    repo_slug: repoSlug,
    commit_sha: commitSha,
    state: ShardBuildState.FAILED,
    allowed_files: [],
    forbidden_files: [],
    symbol_anchors: [],
    adr_constraints: orgCtx.adr_constraints,
    repo_token_est: 0,
    shard_token_est: 0,
    reduction_pct: 0,
    shard_hash: shardHash,
    created_at: now,
  };
}

export async function buildOrGetShard(
  issueKey: string,
  commitSha: string,
  authCtx: AuthContext,
  deps: ShardServiceDeps,
): Promise<ShardSnapshot> {
  if (authCtx.kind !== 'user' && authCtx.kind !== 'webhook') {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'A user or verified webhook context is required to build a shard.');
  }
  if (authCtx.kind === 'user' && !authCtx.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'A caller accountId is required to build a shard.');
  }
  const now = deps.now ?? nowIso();
  const dataMode: DataMode = deps.dataMode ?? 'FIXTURE';
  const repoSlug = deps.repoSlug ?? deps.fixture?.repoSlug ?? (dataMode === 'FIXTURE' ? FIXTURE_REPO_SLUG : 'repository');
  const existing = deps.repos.getShardByKey(issueKey, repoSlug, commitSha);
  if (existing) {
    const cached = await deps.repos.getShardById(existing.shard_id);
    return cached ?? existing;
  }

  let orgCtx: OrgContextBundle;
  if (deps.resolveOrgContext) {
    orgCtx = await deps.resolveOrgContext(issueKey, authCtx);
  } else if (dataMode === 'FIXTURE') {
    const base =
      deps.fixture?.orgContext ??
      (issueKey === FIXTURE_ISSUE_KEY ? FIXTURE_DEMO.org_context : emptyOrgContext(issueKey, 'FIXTURE'));
    orgCtx = { ...base, issue_key: issueKey, source_mode: 'FIXTURE' };
  } else {
    if (authCtx.kind !== 'user') {
      throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'A user context is required for live context resolution.');
    }
    orgCtx = await resolveOrgContext(issueKey, authCtx, { ...(deps.contextDeps ?? {}), mode: 'LIVE' });
  }

  const files: RepoFile[] = deps.resolveRepoFiles
    ? await deps.resolveRepoFiles(issueKey, commitSha, authCtx)
    : dataMode === 'FIXTURE'
      ? deps.fixture?.files ?? FIXTURE_DEMO.files
      : [];
  const issueMetadata = deps.resolveIssueMetadata
    ? await deps.resolveIssueMetadata(issueKey, authCtx)
    : dataMode === 'FIXTURE'
      ? deps.fixture?.issueMetadata ?? FIXTURE_DEMO.issue
      : {};

  const totalBytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content, 'utf8'), 0);
  if (files.length > CALIPER_CAPS.repo_tree_entries_max || totalBytes > CALIPER_CAPS.repo_selected_blob_bytes_max) {
    const failed = failedSnapshot(issueKey, repoSlug, commitSha, now, orgCtx);
    await deps.repos.saveShard(failed, {
      data_mode: dataMode,
      source_mode: orgCtx.source_mode,
      expires_at: deps.repos.expiryFrom(now),
    });
    return failed;
  }

  const graph = buildDependencyGraph(files, {
    repo_slug: repoSlug,
    issue_key: issueKey,
    commit_sha: commitSha,
    issue_metadata: issueMetadata,
  });
  const snapshot = sliceShard(graph, orgCtx, deps.budgetTokens ?? CALIPER_CAPS.shard_token_budget, { now });
  await deps.repos.saveShard(snapshot, {
    data_mode: dataMode,
    source_mode: orgCtx.source_mode,
    expires_at: deps.repos.expiryFrom(now),
  });
  return snapshot;
}
