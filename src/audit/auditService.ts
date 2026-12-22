import type { Repositories } from '../storage/repositories.ts';
import { toPublicAudit } from '../storage/repositories.ts';
import type {
  AuditFinding,
  AuditRun,
  AuditRunInternal,
  AuthContext,
  ShardSnapshot,
  TracePayload,
  WorkspaceConfig,
} from '../shared/types.ts';
import type { DataMode } from '../shared/enums.ts';
import {
  AuditRunState,
  BriefSource,
  ShardBuildState,
  TraceRunState,
} from '../shared/enums.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { addHoursIso, canonicalJson, nowIso, sha256Hex, stableId } from '../shared/canonical.ts';
import { detectTraceAnomalies } from '../relatetrace/loopDetector.ts';
import { diffTraceAgainstShard } from '../relatetrace/boundaryDiff.ts';
import { normalizeTraceDetailed } from '../relatetrace/normalizer.ts';
import { countFindings, evaluateAudit, synthesizeBrief } from './auditEngine.ts';
import { enhanceBrief } from './llmBriefAdapter.ts';
import { expireStaleOverrides } from './overrideService.ts';
import { nextIntegrity, transitionAuditCas } from './stateMachine.ts';

export interface LlmDeps {
  config: WorkspaceConfig;
  callLlm?: (prompt: string) => Promise<string>;
  timeoutMs?: number;
}

export interface AuditDeps {
  now?: string;
  deadlineHours?: number;
  dataMode?: DataMode;
  commitTimestampMs?: number;
  commitTimestampSource?: 'LIVE' | 'FIXTURE' | 'MISSING_ZERO';
  llm?: LlmDeps;
  getOrBuildShard: (issueKey: string, commitSha: string, ctx: AuthContext, dataMode?: DataMode) => Promise<ShardSnapshot>;
}

export interface CreateAuditParams {
  issue_key: string;
  pr_id: string;
  commit_sha: string;
  shard_id: string;
  commit_timestamp_ms?: number;
  commit_timestamp_source?: 'LIVE' | 'FIXTURE' | 'MISSING_ZERO';
  data_mode?: DataMode;
  now: string;
}

function compareOrdering(aMs: number, aSha: string, bMs: number, bSha: string): number {
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  return Buffer.compare(Buffer.from(aSha, 'utf8'), Buffer.from(bSha, 'utf8'));
}

export function emptyIntegrityHash(): string {
  return sha256Hex(canonicalJson([]));
}

export function createAuditIfAbsent(repos: Repositories, params: CreateAuditParams): AuditRunInternal {
  const existing = repos.getAuditByCommit(params.issue_key, params.pr_id, params.commit_sha);
  if (existing) return existing;
  const latest = repos.getLatestAudit(params.issue_key, params.pr_id);
  const timestampMs = params.commit_timestamp_ms ?? 0;
  const timestampSource =
    params.commit_timestamp_source ?? (params.commit_timestamp_ms === undefined ? 'MISSING_ZERO' : 'FIXTURE');
  const dataMode = params.data_mode ?? 'FIXTURE';
  const auditId = stableId('audit', params.issue_key, params.pr_id, params.commit_sha);
  const isNewer = !latest || compareOrdering(timestampMs, params.commit_sha, latest.commit_timestamp_ms, latest.commit_sha) > 0;
  const inserted: AuditRunInternal = {
    audit_id: auditId,
    issue_key: params.issue_key,
    pr_id: params.pr_id,
    commit_sha: params.commit_sha,
    shard_id: params.shard_id,
    trace_id: null,
    state: AuditRunState.PENDING,
    findings: [],
    brief_text: '',
    brief_source: BriefSource.DETERMINISTIC,
    is_latest: isNewer,
    created_at: params.now,
    superseded_by_audit_id: null,
    commit_timestamp_ms: timestampMs,
    commit_timestamp_source: timestampSource,
    data_mode: dataMode,
    integrity_events_json: '[]',
    integrity_hash: emptyIntegrityHash(),
  };
  repos.insertAudit({ ...inserted, expires_at: repos.expiryFrom(params.now) });

  if (latest && !isNewer) {
    const superseded = transitionAuditCas(
      repos,
      auditId,
      AuditRunState.SUPERSEDED,
      { superseded_by_audit_id: latest.audit_id, is_latest: false },
      params.now,
    );
    if (superseded.ok && superseded.audit) return superseded.audit;
  } else if (latest && isNewer) {
    const siblings = repos.listAuditsForIssuePr(params.issue_key, params.pr_id);
    for (const sibling of siblings) {
      if (sibling.audit_id === auditId) continue;
      const canSupersede = isSupersedable(sibling.state);
      if (canSupersede) {
        const result = transitionAuditCas(
          repos,
          sibling.audit_id,
          AuditRunState.SUPERSEDED,
          { superseded_by_audit_id: auditId, is_latest: false },
          params.now,
        );
        if (!result.ok) clearLatestFlag(repos, sibling, params.now);
      } else if (sibling.is_latest) {
        clearLatestFlag(repos, sibling, params.now);
      }
    }
  }
  const fresh = repos.getAuditById(auditId);
  return fresh ?? inserted;
}

function isSupersedable(state: AuditRunState): boolean {
  return (
    state === AuditRunState.PENDING ||
    state === AuditRunState.EVALUATING ||
    state === AuditRunState.PASSED ||
    state === AuditRunState.PASSED_WITH_WARNINGS ||
    state === AuditRunState.UNTRACED ||
    state === AuditRunState.VIOLATION_BLOCKED ||
    state === AuditRunState.OVERRIDE_APPROVED
  );
}

function clearLatestFlag(repos: Repositories, audit: AuditRunInternal, now: string): void {
  const integrity = nextIntegrity(audit, audit.state, now);
  repos.updateAuditCas(audit.audit_id, audit.integrity_hash, {
    state: audit.state,
    trace_id: audit.trace_id,
    findings: audit.findings,
    brief_text: audit.brief_text,
    brief_source: audit.brief_source,
    is_latest: false,
    superseded_by_audit_id: audit.superseded_by_audit_id,
    integrity_events_json: integrity.integrity_events_json,
    integrity_hash: integrity.integrity_hash,
  });
}

function updateAuditSameState(
  repos: Repositories,
  audit: AuditRunInternal,
  patch: {
    trace_id?: string | null;
    findings?: AuditFinding[];
    brief_text?: string;
    brief_source?: string;
    is_latest?: boolean;
    superseded_by_audit_id?: string | null;
  },
  now: string,
): AuditRunInternal | null {
  const integrity = nextIntegrity(audit, audit.state, now);
  const changes = repos.updateAuditCas(audit.audit_id, audit.integrity_hash, {
    state: audit.state,
    trace_id: patch.trace_id !== undefined ? patch.trace_id : audit.trace_id,
    findings: patch.findings !== undefined ? patch.findings : audit.findings,
    brief_text: patch.brief_text !== undefined ? patch.brief_text : audit.brief_text,
    brief_source: patch.brief_source !== undefined ? patch.brief_source : audit.brief_source,
    is_latest: patch.is_latest !== undefined ? patch.is_latest : audit.is_latest,
    superseded_by_audit_id:
      patch.superseded_by_audit_id !== undefined ? patch.superseded_by_audit_id : audit.superseded_by_audit_id,
    integrity_events_json: integrity.integrity_events_json,
    integrity_hash: integrity.integrity_hash,
  });
  if (changes !== 1) return repos.getAuditById(audit.audit_id);
  return repos.getAuditById(audit.audit_id);
}

function minimalShardForAudit(audit: AuditRunInternal): ShardSnapshot {
  return {
    shard_id: audit.shard_id,
    issue_key: audit.issue_key,
    repo_slug: 'unknown',
    commit_sha: audit.commit_sha,
    state: ShardBuildState.COMPLETED,
    allowed_files: [],
    forbidden_files: [],
    symbol_anchors: [],
    adr_constraints: [],
    repo_token_est: 0,
    shard_token_est: 0,
    reduction_pct: 0,
    shard_hash: '',
    created_at: audit.created_at,
  };
}

export async function finalizeAudit(
  repos: Repositories,
  auditId: string,
  options: {
    shard: ShardSnapshot;
    trace: TracePayload | null;
    now: string;
    deadlineHours?: number;
    invalidInput?: boolean;
    llm?: LlmDeps;
  },
): Promise<AuditRunInternal> {
  const current = repos.getAuditById(auditId);
  if (!current) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Audit not found.');
  if (current.state !== AuditRunState.PENDING && current.state !== AuditRunState.EVALUATING) {
    return current;
  }
  const trace = options.trace;
  const findings =
    trace && trace.state === TraceRunState.ACCEPTED
      ? [...detectTraceAnomalies(trace), ...diffTraceAgainstShard(trace, options.shard)]
      : [];
  const evaluation = evaluateAudit({
    shard: options.shard,
    trace,
    findings,
    audit_created_at: current.created_at,
    now: options.now,
    deadlineHours: options.deadlineHours,
    invalidInput: options.invalidInput,
  });
  let briefText = evaluation.brief_text;
  let briefSource: BriefSource = BriefSource.DETERMINISTIC;
  if (options.llm) {
    const enhanced = await enhanceBrief({
      deterministicBrief: evaluation.brief_text,
      config: options.llm.config,
      shard: options.shard,
      findings,
      auditState: evaluation.state,
      callLlm: options.llm.callLlm,
      timeoutMs: options.llm.timeoutMs,
    });
    briefText = enhanced.brief_text;
    briefSource = enhanced.brief_source;
  }
  const traceId = trace ? trace.trace_id : current.trace_id;

  if (evaluation.state === AuditRunState.EVALUATING) {
    if (current.state === AuditRunState.PENDING) {
      const first = transitionAuditCas(
        repos,
        auditId,
        AuditRunState.EVALUATING,
        {
          trace_id: traceId,
          findings,
          brief_text: briefText,
          brief_source: briefSource,
        },
        options.now,
      );
      if (first.ok && first.audit) return first.audit;
    } else {
      const updated = updateAuditSameState(
        repos,
        current,
        { trace_id: traceId, findings, brief_text: briefText, brief_source: briefSource },
        options.now,
      );
      if (updated) return updated;
    }
    return repos.getAuditById(auditId) ?? current;
  }

  let row = current;
  if (row.state === AuditRunState.PENDING) {
    const first = transitionAuditCas(
      repos,
      auditId,
      AuditRunState.EVALUATING,
      { trace_id: traceId, findings, brief_text: briefText, brief_source: briefSource },
      options.now,
    );
    if (!first.ok || !first.audit) throw new CaliperError(ERROR_CODES.CONFLICT, 'Audit changed concurrently.');
    row = first.audit;
  }
  const final = transitionAuditCas(
    repos,
    auditId,
    evaluation.state,
    { trace_id: traceId, findings, brief_text: briefText, brief_source: briefSource },
    options.now,
  );
  if (!final.ok || !final.audit) {
    const fresh = repos.getAuditById(auditId);
    if (fresh) return fresh;
    throw new CaliperError(ERROR_CODES.CONFLICT, 'Audit changed concurrently.');
  }
  return final.audit;
}

export async function reconcileAuditDeadline(
  repos: Repositories,
  auditId: string,
  now: string,
  deadlineHours = 24,
): Promise<AuditRunInternal | null> {
  const audit = repos.getAuditById(auditId);
  if (!audit) return null;
  if (audit.state !== AuditRunState.EVALUATING && audit.state !== AuditRunState.PENDING) return audit;
  if (audit.trace_id) {
    const trace = repos.getTraceById(audit.trace_id);
    if (trace && trace.state === TraceRunState.ACCEPTED) return audit;
  }
  const deadline = addHoursIso(audit.created_at, deadlineHours);
  if (new Date(now).getTime() < new Date(deadline).getTime()) return audit;
  const shard = (await repos.getShardById(audit.shard_id)) ?? minimalShardForAudit(audit);
  return finalizeAudit(repos, auditId, { shard, trace: null, now, deadlineHours });
}

export type SubmitTraceResult =
  | { kind: 'rejected'; status: 400; trace: TracePayload; reason: string }
  | {
      kind: 'accepted';
      status: 200;
      trace: TracePayload;
      audit: AuditRun;
      replayed: boolean;
    }
  | {
      kind: 'finalized_conflict';
      status: 409;
      trace: TracePayload;
      audit: AuditRun;
      result_code: 'AUDIT_ALREADY_FINALIZED_FOR_COMMIT';
    };

export async function submitExecutionTrace(
  repos: Repositories,
  rawInput: unknown,
  ctx: AuthContext,
  deps: AuditDeps,
): Promise<SubmitTraceResult> {
  const now = deps.now ?? nowIso();
  const deadlineHours = deps.deadlineHours ?? 24;
  const dataMode = deps.dataMode ?? 'FIXTURE';
  const normalized = normalizeTraceDetailed(rawInput, { now });
  const trace = normalized.trace;
  if (!normalized.valid) {
    if (trace.issue_key && trace.pr_id && trace.commit_sha) {
      repos.insertTraceIfAbsent(trace, { data_mode: dataMode, expires_at: repos.expiryFrom(now) });
    }
    return { kind: 'rejected', status: 400, trace, reason: normalized.reason ?? 'Invalid trace' };
  }

  const existingTrace = repos.getTraceByDigest(trace.issue_key, trace.pr_id, trace.commit_sha, trace.trace_digest);
  if (existingTrace) {
    let audit = repos.getAuditByCommit(trace.issue_key, trace.pr_id, trace.commit_sha);
    if (audit) {
      audit = (await reconcileAuditDeadline(repos, audit.audit_id, now, deadlineHours)) ?? audit;
      return { kind: 'accepted', status: 200, trace: existingTrace, audit: toPublicAudit(audit), replayed: true };
    }
  }

  const storedTrace = existingTrace ?? repos.insertTraceIfAbsent({ ...trace, state: TraceRunState.RECEIVED }, {
    data_mode: dataMode,
    expires_at: repos.expiryFrom(now),
  });
  if (!existingTrace) {
    repos.updateTraceState(storedTrace.trace_id, TraceRunState.VALIDATING);
    repos.updateTraceState(storedTrace.trace_id, TraceRunState.ACCEPTED);
  }
  const acceptedTrace: TracePayload = { ...storedTrace, state: TraceRunState.ACCEPTED };

  let audit = repos.getAuditByCommit(trace.issue_key, trace.pr_id, trace.commit_sha);
  if (audit) {
    audit = (await reconcileAuditDeadline(repos, audit.audit_id, now, deadlineHours)) ?? audit;
  }
  if (!audit) {
    const shard = await deps.getOrBuildShard(trace.issue_key, trace.commit_sha, ctx, dataMode);
    audit = createAuditIfAbsent(repos, {
      issue_key: trace.issue_key,
      pr_id: trace.pr_id,
      commit_sha: trace.commit_sha,
      shard_id: shard.shard_id,
      commit_timestamp_ms: deps.commitTimestampMs,
      commit_timestamp_source: deps.commitTimestampSource,
      data_mode: dataMode,
      now,
    });
  }
  if (audit.state !== AuditRunState.PENDING && audit.state !== AuditRunState.EVALUATING) {
    return {
      kind: 'finalized_conflict',
      status: 409,
      trace: acceptedTrace,
      audit: toPublicAudit(audit),
      result_code: 'AUDIT_ALREADY_FINALIZED_FOR_COMMIT',
    };
  }
  let shard = await repos.getShardById(audit.shard_id);
  if (!shard) {
    shard = await deps.getOrBuildShard(trace.issue_key, trace.commit_sha, ctx, dataMode);
  }
  const finalized = await finalizeAudit(repos, audit.audit_id, {
    shard,
    trace: acceptedTrace,
    now,
    deadlineHours,
    llm: deps.llm,
  });
  return { kind: 'accepted', status: 200, trace: acceptedTrace, audit: toPublicAudit(finalized), replayed: Boolean(existingTrace) };
}

export interface AuditRequestInput {
  issue_key: string;
  pr_id: string;
  commit_sha: string;
  changed_files: string[];
}

export async function auditPrAgainstShard(
  repos: Repositories,
  input: AuditRequestInput,
  ctx: AuthContext,
  deps: AuditDeps,
): Promise<AuditRun> {
  const now = deps.now ?? nowIso();
  const deadlineHours = deps.deadlineHours ?? 24;
  const dataMode = deps.dataMode ?? 'FIXTURE';
  const shard = await deps.getOrBuildShard(input.issue_key, input.commit_sha, ctx, dataMode);
  let audit = createAuditIfAbsent(repos, {
    issue_key: input.issue_key,
    pr_id: input.pr_id,
    commit_sha: input.commit_sha,
    shard_id: shard.shard_id,
    commit_timestamp_ms: deps.commitTimestampMs,
    commit_timestamp_source: deps.commitTimestampSource,
    data_mode: dataMode,
    now,
  });
  if (audit.state === AuditRunState.SUPERSEDED || audit.state === AuditRunState.FAILED || audit.state === AuditRunState.ABORTED) {
    return toPublicAudit(audit);
  }
  if (audit.state === AuditRunState.PENDING || audit.state === AuditRunState.EVALUATING) {
    const trace = repos.getAcceptedTraceForCommit(input.issue_key, input.pr_id, input.commit_sha);
    const finalized = await finalizeAudit(repos, audit.audit_id, {
      shard,
      trace,
      now,
      deadlineHours,
      llm: deps.llm,
    });
    audit = finalized;
  }
  return toPublicAudit(audit);
}

export async function getAuditBrief(
  repos: Repositories,
  issueKey: string,
  prId: string,
  options: { now?: string; deadlineHours?: number } = {},
): Promise<{ audit_id: string; state: AuditRunState; brief_source: BriefSource; brief_text: string; findings: AuditFinding[] } | null> {
  const now = options.now ?? nowIso();
  let audit = repos.getLatestAudit(issueKey, prId);
  if (!audit) return null;
  audit = (await reconcileAuditDeadline(repos, audit.audit_id, now, options.deadlineHours ?? 24)) ?? audit;
  return {
    audit_id: audit.audit_id,
    state: audit.state,
    brief_source: audit.brief_source,
    brief_text: audit.brief_text,
    findings: audit.findings,
  };
}

export function encodeCursor(audit: { created_at: string; audit_id: string }): string {
  return Buffer.from(JSON.stringify({ created_at: audit.created_at, audit_id: audit.audit_id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeCursor(cursor: string): { createdAt: string; auditId: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed.created_at !== 'string' || typeof parsed.audit_id !== 'string') {
      throw new Error('bad cursor');
    }
    return { createdAt: parsed.created_at, auditId: parsed.audit_id };
  } catch {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid cursor.');
  }
}

export function listViolationEvents(
  repos: Repositories,
  args: { issue_key?: string; severity?: 'WARN' | 'BLOCK'; cursor?: string; limit?: number },
): { events: AuditRun[]; next_cursor: string | null } {
  const limit = args.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'limit must be an integer between 1 and 100.');
  }
  const cursor = args.cursor ? decodeCursor(args.cursor) : undefined;
  const rows = repos.listViolationEvents({
    issueKey: args.issue_key,
    severity: args.severity,
    cursor,
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const events = page.map(toPublicAudit);
  const nextCursor = hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : null;
  return { events, next_cursor: nextCursor };
}

export async function reconcileMissingTraces(
  repos: Repositories,
  options: { now?: string; deadlineHours?: number; batchSize?: number } = {},
): Promise<{ processed: number; untraced: number; skipped: number }> {
  const now = options.now ?? nowIso();
  const deadlineHours = options.deadlineHours ?? 24;
  const batchSize = options.batchSize ?? 100;
  const pending = repos.listAuditsByState(AuditRunState.PENDING, batchSize);
  const evaluating = repos.listAuditsByState(AuditRunState.EVALUATING, batchSize);
  const candidates = [...pending, ...evaluating]
    .sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
      return a.audit_id < b.audit_id ? -1 : a.audit_id > b.audit_id ? 1 : 0;
    })
    .slice(0, batchSize);
  let processed = 0;
  let untraced = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    const accepted = repos.getAcceptedTraceForCommit(candidate.issue_key, candidate.pr_id, candidate.commit_sha);
    const attachedTrace = candidate.trace_id ? repos.getTraceById(candidate.trace_id) : null;
    if (accepted || (attachedTrace && attachedTrace.state === TraceRunState.ACCEPTED)) {
      skipped += 1;
      continue;
    }
    const deadline = addHoursIso(candidate.created_at, deadlineHours);
    if (new Date(now).getTime() < new Date(deadline).getTime()) {
      skipped += 1;
      continue;
    }
    let row = candidate;
    if (row.state === AuditRunState.PENDING) {
      const first = transitionAuditCas(repos, row.audit_id, AuditRunState.EVALUATING, {}, now);
      if (!first.ok || !first.audit) {
        skipped += 1;
        continue;
      }
      row = first.audit;
    }
    if (row.state !== AuditRunState.EVALUATING) {
      skipped += 1;
      continue;
    }
    const shard = (await repos.getShardById(row.shard_id)) ?? minimalShardForAudit(row);
    const evaluation = evaluateAudit({
      shard,
      trace: null,
      findings: row.findings,
      audit_created_at: row.created_at,
      now,
      deadlineHours,
    });
    if (evaluation.state !== AuditRunState.UNTRACED) {
      skipped += 1;
      continue;
    }
    const final = transitionAuditCas(
      repos,
      row.audit_id,
      AuditRunState.UNTRACED,
      { findings: evaluation.findings, brief_text: evaluation.brief_text, brief_source: BriefSource.DETERMINISTIC },
      now,
    );
    if (final.ok) {
      processed += 1;
      untraced += 1;
    } else {
      skipped += 1;
    }
  }
  return { processed, untraced, skipped };
}

export interface RetentionCleanupResult {
  policy_authorized: boolean;
  expired_overrides: number;
  deleted_overrides: number;
  deleted_a2a_jobs: number;
  deleted_audits: number;
  deleted_traces: number;
  deleted_shards: number;
}

export async function cleanupRetention(
  repos: Repositories,
  options: { now?: string; policyAuthorized?: boolean; batchSize?: number } = {},
): Promise<RetentionCleanupResult> {
  const now = options.now ?? nowIso();
  const batchSize = options.batchSize ?? 100;
  const result: RetentionCleanupResult = {
    policy_authorized: options.policyAuthorized === true,
    expired_overrides: 0,
    deleted_overrides: 0,
    deleted_a2a_jobs: 0,
    deleted_audits: 0,
    deleted_traces: 0,
    deleted_shards: 0,
  };
  if (!options.policyAuthorized) return result;
  let budget = batchSize;
  result.expired_overrides = expireStaleOverrides(repos, now, budget);
  for (const override of repos.listExpiredOverrides(now, budget)) {
    if (budget <= 0) break;
    repos.deleteOverride(override.override_id);
    result.deleted_overrides += 1;
    budget -= 1;
  }
  for (const job of repos.listExpiredA2AJobs(now, budget)) {
    if (budget <= 0) break;
    repos.deleteA2AJob(job.job_id);
    result.deleted_a2a_jobs += 1;
    budget -= 1;
  }
  for (const audit of repos.listExpiredAudits(now, budget)) {
    if (budget <= 0) break;
    if (repos.countNonExpiredOverridesForAudit(audit.audit_id, now) > 0) continue;
    repos.deleteAudit(audit.audit_id);
    result.deleted_audits += 1;
    budget -= 1;
  }
  for (const trace of repos.listExpiredTraces(now, budget)) {
    if (budget <= 0) break;
    if (repos.countNonExpiredAuditsForTrace(trace.trace_id, now) > 0) continue;
    repos.deleteTrace(trace.trace_id);
    result.deleted_traces += 1;
    budget -= 1;
  }
  for (const shard of repos.listExpiredShards(now, budget)) {
    if (budget <= 0) break;
    if (repos.countNonExpiredAuditsForShard(shard.shard_id, now) > 0) continue;
    await repos.deleteShard(shard.shard_id);
    result.deleted_shards += 1;
    budget -= 1;
  }
  return result;
}

export function briefCounts(findings: AuditFinding[]): { INFO: number; WARN: number; BLOCK: number; total: number } {
  return countFindings(findings);
}

export { synthesizeBrief };
