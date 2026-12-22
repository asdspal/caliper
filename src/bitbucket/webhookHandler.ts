import type { Repositories } from '../storage/repositories.ts';
import { toPublicAudit } from '../storage/repositories.ts';
import type { AuditRun, AuthContext, ShardSnapshot } from '../shared/types.ts';
import type { DataMode } from '../shared/enums.ts';
import { AuditRunState, ShardBuildState } from '../shared/enums.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { canonicalJson, nowIso, sha256Hex, stableId } from '../shared/canonical.ts';
import { createAuditIfAbsent, finalizeAudit } from '../audit/auditService.ts';

export interface BitbucketPrEvent {
  authCtx: AuthContext;
  workspaceSlug: string;
  repoSlug: string;
  prId: string;
  commitSha: string;
  commitTimestampMs?: number;
  title?: string;
  sourceBranch?: string;
  commitMessages?: string[];
  changedFiles?: string[];
  dataMode?: DataMode;
}

export interface WebhookDeps {
  repos: Repositories;
  configuredWorkspace?: string;
  configuredRepo?: string;
  now?: string;
  dataMode?: DataMode;
  getOrBuildShard: (issueKey: string, commitSha: string, ctx: AuthContext, dataMode?: DataMode) => Promise<ShardSnapshot>;
}

export interface WebhookResult {
  duplicate: boolean;
  issue_key: string;
  audit: AuditRun;
}

export function extractJiraIssueKeys(text: string): string[] {
  const keys = new Set<string>();
  const pattern = /\b([A-Za-z][A-Za-z0-9]+-\d+)\b/g;
  for (const match of text.matchAll(pattern)) keys.add(match[1].toUpperCase());
  return [...keys].sort();
}

export function extractIssueKeyFromEvent(event: Pick<BitbucketPrEvent, 'title' | 'sourceBranch' | 'commitMessages'>): string {
  const sources: string[] = [];
  if (event.title) sources.push(event.title);
  if (event.sourceBranch) sources.push(event.sourceBranch);
  for (const message of event.commitMessages ?? []) if (message) sources.push(message);
  const keys = new Set<string>();
  for (const source of sources) {
    for (const key of extractJiraIssueKeys(source)) keys.add(key);
  }
  const distinct = [...keys].sort();
  if (distinct.length === 0) {
    throw new CaliperError(ERROR_CODES.ISSUE_LINK_NOT_FOUND, 'No Jira issue key was found in the PR event.');
  }
  if (distinct.length > 1) {
    throw new CaliperError(ERROR_CODES.ISSUE_LINK_AMBIGUOUS, 'Multiple distinct Jira issue keys were found in the PR event.');
  }
  return distinct[0];
}

export async function handleBitbucketPrWebhook(event: BitbucketPrEvent, deps: WebhookDeps): Promise<WebhookResult> {
  if (event.authCtx.kind !== 'webhook' || !event.authCtx.installationId || !event.authCtx.eventId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'A platform-authenticated webhook context is required.');
  }
  if (!event.workspaceSlug || !event.repoSlug || !event.prId || !event.commitSha) {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'PR event is missing required binding fields.');
  }
  if (deps.configuredWorkspace && event.workspaceSlug !== deps.configuredWorkspace) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'PR event workspace does not match the configured workspace.');
  }
  if (deps.configuredRepo && event.repoSlug !== deps.configuredRepo) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'PR event repository does not match the configured repository.');
  }
  const issueKey = extractIssueKeyFromEvent(event);
  const now = deps.now ?? nowIso();
  const dataMode: DataMode = event.dataMode ?? deps.dataMode ?? 'LIVE';

  const existing = deps.repos.getAuditByCommit(issueKey, event.prId, event.commitSha);
  if (existing) {
    return { duplicate: true, issue_key: issueKey, audit: toPublicAudit(existing) };
  }

  let shard: ShardSnapshot;
  try {
    shard = await deps.getOrBuildShard(issueKey, event.commitSha, event.authCtx, dataMode);
  } catch {
    const failedHash = sha256Hex(
      canonicalJson({ issue_key: issueKey, commit_sha: event.commitSha, state: ShardBuildState.FAILED }),
    );
    shard = {
      shard_id: stableId('shard', issueKey, event.repoSlug, event.commitSha, failedHash),
      issue_key: issueKey,
      repo_slug: event.repoSlug,
      commit_sha: event.commitSha,
      state: ShardBuildState.FAILED,
      allowed_files: [],
      forbidden_files: [],
      symbol_anchors: [],
      adr_constraints: [],
      repo_token_est: 0,
      shard_token_est: 0,
      reduction_pct: 0,
      shard_hash: failedHash,
      created_at: now,
    };
  }

  const timestampSource = event.commitTimestampMs === undefined ? 'MISSING_ZERO' : dataMode === 'FIXTURE' ? 'FIXTURE' : 'LIVE';
  const pending = createAuditIfAbsent(deps.repos, {
    issue_key: issueKey,
    pr_id: event.prId,
    commit_sha: event.commitSha,
    shard_id: shard.shard_id,
    commit_timestamp_ms: event.commitTimestampMs ?? 0,
    commit_timestamp_source: timestampSource,
    data_mode: dataMode,
    now,
  });
  const finalized = await finalizeAudit(deps.repos, pending.audit_id, {
    shard,
    trace: deps.repos.getAcceptedTraceForCommit(issueKey, event.prId, event.commitSha),
    now,
    deadlineHours: 24,
  });
  return { duplicate: false, issue_key: issueKey, audit: toPublicAudit(finalized) };
}

export async function bitbucketPullRequestHandler(event: BitbucketPrEvent, deps: WebhookDeps): Promise<WebhookResult> {
  return handleBitbucketPrWebhook(event, deps);
}
