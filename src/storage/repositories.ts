import type { SqlDb } from './sqlSchema.ts';
import type {
  A2AJobRecord,
  AuditFinding,
  AuditRun,
  AuditRunInternal,
  OverrideRequest,
  SeedMeta,
  ShardSnapshot,
  SourceMode,
  TracePayload,
  WorkspaceConfig,
} from '../shared/types.ts';
import type { AuditRunState, DataMode, OverrideState, TraceRunState } from '../shared/enums.ts';
import { ShardBuildState } from '../shared/enums.ts';
import { addDaysIso, canonicalJson, nowIso, sha256Hex } from '../shared/canonical.ts';

export interface KvStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export class MemoryKvStore implements KvStore {
  readonly values = new Map<string, string>();
  writes = 0;
  removes = 0;

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async put(key: string, value: string): Promise<void> {
    this.writes += 1;
    this.values.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.removes += 1;
    this.values.delete(key);
  }
}

export const SHARD_CACHE_PREFIX = 'shard:v1:';
export const CACHE_ELIGIBLE_SHARD_STATES: readonly ShardBuildState[] = [
  ShardBuildState.COMPLETED,
  ShardBuildState.UNANCHORED,
  ShardBuildState.EMPTY,
];

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ShardRowMeta {
  data_mode: DataMode;
  source_mode: SourceMode;
  expires_at: string;
}

export interface TraceRowMeta {
  data_mode: DataMode;
  expires_at: string;
}

export interface AuditInsert extends AuditRunInternal {
  expires_at: string;
}

export interface OverrideInsert extends OverrideRequest {
  expires_at: string;
  data_mode: DataMode;
}

export interface A2AJobInsert {
  job_id: string;
  audit_id: string | null;
  endpoint_host: string | null;
  state: string;
  request_digest: string;
  response_digest: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  data_mode: DataMode;
}

export interface AuditUpdateFields {
  state: AuditRunState;
  trace_id?: string | null;
  findings?: AuditFinding[];
  brief_text?: string;
  brief_source?: string;
  is_latest?: boolean;
  superseded_by_audit_id?: string | null;
  integrity_events_json: string;
  integrity_hash: string;
}

export class Repositories {
  readonly db: SqlDb;
  readonly kv: KvStore;
  readonly retentionDays: number;

  constructor(db: SqlDb, kv: KvStore = new MemoryKvStore(), options: { retentionDays?: number } = {}) {
    this.db = db;
    this.kv = kv;
    this.retentionDays = options.retentionDays ?? 30;
  }

  expiryFrom(now: string): string {
    return addDaysIso(now, this.retentionDays);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---------- shards ----------

  async saveShard(snapshot: ShardSnapshot, meta: ShardRowMeta): Promise<ShardSnapshot> {
    const existing = this.db
      .prepare('SELECT shard_id FROM shards WHERE issue_key = ? AND repo_slug = ? AND commit_sha = ?')
      .get<{ shard_id: string }>(snapshot.issue_key, snapshot.repo_slug, snapshot.commit_sha);
    let wroteOrUpdated = true;
    if (existing) {
      if (existing.shard_id === snapshot.shard_id) {
        wroteOrUpdated = false;
      } else {
        this.db
          .prepare(
            `UPDATE shards SET shard_id = ?, state = ?, allowed_files_json = ?, forbidden_files_json = ?,
             symbol_anchors_json = ?, adr_constraints_json = ?, repo_token_est = ?, shard_token_est = ?,
             reduction_pct = ?, shard_hash = ?, data_mode = ?, source_mode = ?, created_at = ?, expires_at = ?
             WHERE shard_id = ?`,
          )
          .run(
            snapshot.shard_id,
            snapshot.state,
            JSON.stringify(snapshot.allowed_files),
            JSON.stringify(snapshot.forbidden_files),
            JSON.stringify(snapshot.symbol_anchors),
            JSON.stringify(snapshot.adr_constraints),
            snapshot.repo_token_est,
            snapshot.shard_token_est,
            snapshot.reduction_pct,
            snapshot.shard_hash,
            meta.data_mode,
            meta.source_mode,
            snapshot.created_at,
            meta.expires_at,
            existing.shard_id,
          );
      }
    } else {
      this.db
        .prepare(
          `INSERT INTO shards (shard_id, issue_key, repo_slug, commit_sha, state, allowed_files_json,
             forbidden_files_json, symbol_anchors_json, adr_constraints_json, repo_token_est, shard_token_est,
             reduction_pct, shard_hash, data_mode, source_mode, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          snapshot.shard_id,
          snapshot.issue_key,
          snapshot.repo_slug,
          snapshot.commit_sha,
          snapshot.state,
          JSON.stringify(snapshot.allowed_files),
          JSON.stringify(snapshot.forbidden_files),
          JSON.stringify(snapshot.symbol_anchors),
          JSON.stringify(snapshot.adr_constraints),
          snapshot.repo_token_est,
          snapshot.shard_token_est,
          snapshot.reduction_pct,
          snapshot.shard_hash,
          meta.data_mode,
          meta.source_mode,
          snapshot.created_at,
          meta.expires_at,
        );
    }
    if (wroteOrUpdated && CACHE_ELIGIBLE_SHARD_STATES.includes(snapshot.state)) {
      await this.kv.put(`${SHARD_CACHE_PREFIX}${snapshot.shard_id}`, canonicalJson(snapshot));
    }
    return snapshot;
  }

  async getShardById(shardId: string): Promise<ShardSnapshot | null> {
    const cached = await this.kv.get(`${SHARD_CACHE_PREFIX}${shardId}`);
    if (cached !== undefined) {
      try {
        return JSON.parse(cached) as ShardSnapshot;
      } catch {
        // fall through to SQL
      }
    }
    const row = this.db.prepare('SELECT * FROM shards WHERE shard_id = ?').get<Record<string, unknown>>(shardId);
    return row ? shardFromRow(row) : null;
  }

  getShardByKey(issueKey: string, repoSlug: string, commitSha: string): ShardSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM shards WHERE issue_key = ? AND repo_slug = ? AND commit_sha = ?')
      .get<Record<string, unknown>>(issueKey, repoSlug, commitSha);
    return row ? shardFromRow(row) : null;
  }

  getLatestShardForIssue(issueKey: string): ShardSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM shards WHERE issue_key = ? ORDER BY created_at DESC, shard_id DESC LIMIT 1')
      .get<Record<string, unknown>>(issueKey);
    return row ? shardFromRow(row) : null;
  }

  listShardsForIssue(issueKey: string): ShardSnapshot[] {
    return this.db
      .prepare('SELECT * FROM shards WHERE issue_key = ? ORDER BY created_at DESC, shard_id DESC')
      .all<Record<string, unknown>>(issueKey)
      .map(shardFromRow);
  }

  listExpiredShards(cutoffIso: string, limit: number): ShardSnapshot[] {
    return this.db
      .prepare('SELECT * FROM shards WHERE expires_at <= ? ORDER BY expires_at ASC, shard_id ASC LIMIT ?')
      .all<Record<string, unknown>>(cutoffIso, limit)
      .map(shardFromRow);
  }

  async deleteShard(shardId: string): Promise<void> {
    this.db.prepare('DELETE FROM shards WHERE shard_id = ?').run(shardId);
    await this.kv.remove(`${SHARD_CACHE_PREFIX}${shardId}`);
  }

  // ---------- traces ----------

  insertTraceIfAbsent(trace: TracePayload, meta: TraceRowMeta): TracePayload {
    const existing = this.getTraceByDigest(trace.issue_key, trace.pr_id, trace.commit_sha, trace.trace_digest);
    if (existing) return existing;
    this.db
      .prepare(
        `INSERT INTO traces (trace_id, issue_key, pr_id, commit_sha, agent_name, trace_digest, state,
           steps_json, files_touched_json, tests_run_json, tokens_used, received_at, expires_at, data_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trace.trace_id,
        trace.issue_key,
        trace.pr_id,
        trace.commit_sha,
        trace.agent_name,
        trace.trace_digest,
        trace.state,
        JSON.stringify(trace.steps),
        JSON.stringify(trace.files_touched),
        JSON.stringify(trace.tests_run),
        trace.tokens_used,
        trace.received_at,
        meta.expires_at,
        meta.data_mode,
      );
    return trace;
  }

  updateTraceState(traceId: string, state: TraceRunState): void {
    this.db.prepare('UPDATE traces SET state = ? WHERE trace_id = ?').run(state, traceId);
  }

  getTraceById(traceId: string): TracePayload | null {
    const row = this.db.prepare('SELECT * FROM traces WHERE trace_id = ?').get<Record<string, unknown>>(traceId);
    return row ? traceFromRow(row) : null;
  }

  getTraceByDigest(issueKey: string, prId: string, commitSha: string, digest: string): TracePayload | null {
    const row = this.db
      .prepare(
        'SELECT * FROM traces WHERE issue_key = ? AND pr_id = ? AND commit_sha = ? AND trace_digest = ?',
      )
      .get<Record<string, unknown>>(issueKey, prId, commitSha, digest);
    return row ? traceFromRow(row) : null;
  }

  getAcceptedTraceForCommit(issueKey: string, prId: string, commitSha: string): TracePayload | null {
    const row = this.db
      .prepare(
        `SELECT * FROM traces WHERE issue_key = ? AND pr_id = ? AND commit_sha = ? AND state = 'ACCEPTED'
         ORDER BY received_at DESC, trace_id DESC LIMIT 1`,
      )
      .get<Record<string, unknown>>(issueKey, prId, commitSha);
    return row ? traceFromRow(row) : null;
  }

  listTracesForCommit(issueKey: string, prId: string, commitSha: string): TracePayload[] {
    return this.db
      .prepare(
        'SELECT * FROM traces WHERE issue_key = ? AND pr_id = ? AND commit_sha = ? ORDER BY received_at ASC, trace_id ASC',
      )
      .all<Record<string, unknown>>(issueKey, prId, commitSha)
      .map(traceFromRow);
  }

  listExpiredTraces(cutoffIso: string, limit: number): TracePayload[] {
    return this.db
      .prepare('SELECT * FROM traces WHERE expires_at <= ? ORDER BY expires_at ASC, trace_id ASC LIMIT ?')
      .all<Record<string, unknown>>(cutoffIso, limit)
      .map(traceFromRow);
  }

  deleteTrace(traceId: string): void {
    this.db.prepare('DELETE FROM traces WHERE trace_id = ?').run(traceId);
  }

  // ---------- audits ----------

  insertAudit(audit: AuditInsert): AuditRunInternal {
    const existing = this.getAuditByCommit(audit.issue_key, audit.pr_id, audit.commit_sha);
    if (existing) return existing;
    const findings = audit.findings ?? [];
    this.db
      .prepare(
        `INSERT INTO audit_runs (audit_id, issue_key, pr_id, commit_sha, commit_timestamp_ms,
           commit_timestamp_source, shard_id, trace_id, state, findings_json, has_warn, has_block,
           brief_text, brief_source, is_latest, created_at, expires_at, superseded_by_audit_id, data_mode,
           integrity_events_json, integrity_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        audit.audit_id,
        audit.issue_key,
        audit.pr_id,
        audit.commit_sha,
        audit.commit_timestamp_ms,
        audit.commit_timestamp_source,
        audit.shard_id,
        audit.trace_id,
        audit.state,
        JSON.stringify(findings),
        findings.some((f) => f.severity === 'WARN') ? 1 : 0,
        findings.some((f) => f.severity === 'BLOCK') ? 1 : 0,
        audit.brief_text,
        audit.brief_source,
        audit.is_latest ? 1 : 0,
        audit.created_at,
        audit.expires_at,
        audit.superseded_by_audit_id,
        audit.data_mode,
        audit.integrity_events_json,
        audit.integrity_hash,
      );
    return audit;
  }

  getAuditById(auditId: string): AuditRunInternal | null {
    const row = this.db.prepare('SELECT * FROM audit_runs WHERE audit_id = ?').get<Record<string, unknown>>(auditId);
    return row ? auditFromRow(row) : null;
  }

  getAuditByCommit(issueKey: string, prId: string, commitSha: string): AuditRunInternal | null {
    const row = this.db
      .prepare('SELECT * FROM audit_runs WHERE issue_key = ? AND pr_id = ? AND commit_sha = ?')
      .get<Record<string, unknown>>(issueKey, prId, commitSha);
    return row ? auditFromRow(row) : null;
  }

  getLatestAudit(issueKey: string, prId: string): AuditRunInternal | null {
    const row = this.db
      .prepare(
        `SELECT * FROM audit_runs WHERE issue_key = ? AND pr_id = ?
         ORDER BY is_latest DESC, commit_timestamp_ms DESC, commit_sha DESC LIMIT 1`,
      )
      .get<Record<string, unknown>>(issueKey, prId);
    return row ? auditFromRow(row) : null;
  }

  getLatestAuditForIssue(issueKey: string): AuditRunInternal | null {
    const row = this.db
      .prepare(
        `SELECT * FROM audit_runs WHERE issue_key = ?
         ORDER BY is_latest DESC, created_at DESC, audit_id DESC LIMIT 1`,
      )
      .get<Record<string, unknown>>(issueKey);
    return row ? auditFromRow(row) : null;
  }

  listAuditsForIssuePr(issueKey: string, prId: string): AuditRunInternal[] {
    return this.db
      .prepare(
        `SELECT * FROM audit_runs WHERE issue_key = ? AND pr_id = ?
         ORDER BY commit_timestamp_ms DESC, commit_sha DESC, audit_id DESC`,
      )
      .all<Record<string, unknown>>(issueKey, prId)
      .map(auditFromRow);
  }

  listAuditsByState(state: AuditRunState, limit: number): AuditRunInternal[] {
    return this.db
      .prepare('SELECT * FROM audit_runs WHERE state = ? ORDER BY created_at ASC, audit_id ASC LIMIT ?')
      .all<Record<string, unknown>>(state, limit)
      .map(auditFromRow);
  }

  updateAuditCas(auditId: string, expectedIntegrityHash: string, fields: AuditUpdateFields): number {
    const findings = fields.findings ?? [];
    const result = this.db
      .prepare(
        `UPDATE audit_runs SET state = ?, trace_id = ?, findings_json = ?, has_warn = ?, has_block = ?,
           brief_text = ?, brief_source = ?, is_latest = ?, superseded_by_audit_id = ?,
           integrity_events_json = ?, integrity_hash = ?
         WHERE audit_id = ? AND integrity_hash = ?`,
      )
      .run(
        fields.state,
        fields.trace_id ?? null,
        JSON.stringify(findings),
        findings.some((f) => f.severity === 'WARN') ? 1 : 0,
        findings.some((f) => f.severity === 'BLOCK') ? 1 : 0,
        fields.brief_text ?? '',
        fields.brief_source ?? 'DETERMINISTIC',
        fields.is_latest ? 1 : 0,
        fields.superseded_by_audit_id ?? null,
        fields.integrity_events_json,
        fields.integrity_hash,
        auditId,
        expectedIntegrityHash,
      );
    return Number(result.changes);
  }

  listAuditsForShard(shardId: string): AuditRunInternal[] {
    return this.db
      .prepare('SELECT * FROM audit_runs WHERE shard_id = ? ORDER BY audit_id ASC')
      .all<Record<string, unknown>>(shardId)
      .map(auditFromRow);
  }

  listAuditsForTrace(traceId: string): AuditRunInternal[] {
    return this.db
      .prepare('SELECT * FROM audit_runs WHERE trace_id = ? ORDER BY audit_id ASC')
      .all<Record<string, unknown>>(traceId)
      .map(auditFromRow);
  }

  listExpiredAudits(cutoffIso: string, limit: number): AuditRunInternal[] {
    return this.db
      .prepare('SELECT * FROM audit_runs WHERE expires_at <= ? ORDER BY expires_at ASC, audit_id ASC LIMIT ?')
      .all<Record<string, unknown>>(cutoffIso, limit)
      .map(auditFromRow);
  }

  deleteAudit(auditId: string): void {
    this.db.prepare('DELETE FROM audit_runs WHERE audit_id = ?').run(auditId);
  }

  listViolationEvents(options: {
    issueKey?: string;
    severity?: 'WARN' | 'BLOCK';
    cursor?: { createdAt: string; auditId: string };
    limit: number;
  }): AuditRunInternal[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.issueKey) {
      clauses.push('issue_key = ?');
      params.push(options.issueKey);
    }
    if (options.severity === 'WARN') {
      clauses.push('has_warn = 1');
    } else if (options.severity === 'BLOCK') {
      clauses.push('has_block = 1');
    } else {
      clauses.push('(has_warn = 1 OR has_block = 1)');
    }
    if (options.cursor) {
      clauses.push('(created_at < ? OR (created_at = ? AND audit_id < ?))');
      params.push(options.cursor.createdAt, options.cursor.createdAt, options.cursor.auditId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(options.limit);
    return this.db
      .prepare(`SELECT * FROM audit_runs ${where} ORDER BY created_at DESC, audit_id DESC LIMIT ?`)
      .all<Record<string, unknown>>(...params)
      .map(auditFromRow);
  }

  // ---------- overrides ----------

  insertOverride(override: OverrideInsert): OverrideRequest {
    const row = this.db
      .prepare(
        `INSERT INTO overrides (override_id, audit_id, requested_by, decided_by, rationale, state,
           created_at, decided_at, expires_at, data_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        override.override_id,
        override.audit_id,
        override.requested_by,
        override.decided_by,
        override.rationale,
        override.state,
        override.created_at,
        override.decided_at,
        override.expires_at,
        override.data_mode,
      );
    void row;
    return {
      override_id: override.override_id,
      audit_id: override.audit_id,
      requested_by: override.requested_by,
      decided_by: override.decided_by,
      rationale: override.rationale,
      state: override.state,
      created_at: override.created_at,
      decided_at: override.decided_at,
    };
  }

  getOverrideById(overrideId: string): (OverrideRequest & { expires_at: string; data_mode: DataMode }) | null {
    const row = this.db.prepare('SELECT * FROM overrides WHERE override_id = ?').get<Record<string, unknown>>(overrideId);
    if (!row) return null;
    return {
      ...overrideFromRow(row),
      expires_at: String(row.expires_at),
      data_mode: row.data_mode as DataMode,
    };
  }

  listOverridesForAudit(auditId: string): OverrideRequest[] {
    return this.db
      .prepare('SELECT * FROM overrides WHERE audit_id = ? ORDER BY created_at ASC, override_id ASC')
      .all<Record<string, unknown>>(auditId)
      .map(overrideFromRow);
  }

  findRequestedOverride(auditId: string, requestedBy: string, rationale: string): OverrideRequest | null {
    const row = this.db
      .prepare(
        `SELECT * FROM overrides WHERE audit_id = ? AND requested_by = ? AND rationale = ? AND state = 'REQUESTED'
         ORDER BY created_at ASC, override_id ASC LIMIT 1`,
      )
      .get<Record<string, unknown>>(auditId, requestedBy, rationale);
    return row ? overrideFromRow(row) : null;
  }

  updateOverrideDecision(
    overrideId: string,
    state: OverrideState,
    decidedBy: string | null,
    decidedAt: string | null,
  ): number {
    const result = this.db
      .prepare('UPDATE overrides SET state = ?, decided_by = ?, decided_at = ? WHERE override_id = ? AND state = ?')
      .run(state, decidedBy, decidedAt, overrideId, 'REQUESTED');
    return Number(result.changes);
  }

  listExpiredOverrides(cutoffIso: string, limit: number): OverrideRequest[] {
    return this.db
      .prepare(
        `SELECT * FROM overrides WHERE expires_at <= ? AND state IN ('REQUESTED','APPROVED','REJECTED','EXPIRED')
         ORDER BY expires_at ASC, override_id ASC LIMIT ?`,
      )
      .all<Record<string, unknown>>(cutoffIso, limit)
      .map(overrideFromRow);
  }

  deleteOverride(overrideId: string): void {
    this.db.prepare('DELETE FROM overrides WHERE override_id = ?').run(overrideId);
  }

  countNonExpiredOverridesForAudit(auditId: string, cutoffIso: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM overrides WHERE audit_id = ? AND expires_at > ?')
      .get<{ n: number }>(auditId, cutoffIso);
    return Number(row?.n ?? 0);
  }

  countNonExpiredAuditsForShard(shardId: string, cutoffIso: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM audit_runs WHERE shard_id = ? AND expires_at > ?')
      .get<{ n: number }>(shardId, cutoffIso);
    return Number(row?.n ?? 0);
  }

  countNonExpiredAuditsForTrace(traceId: string, cutoffIso: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM audit_runs WHERE trace_id = ? AND expires_at > ?')
      .get<{ n: number }>(traceId, cutoffIso);
    return Number(row?.n ?? 0);
  }

  // ---------- a2a jobs ----------

  insertA2AJob(job: A2AJobInsert): A2AJobRecord {
    this.db
      .prepare(
        `INSERT INTO a2a_jobs (job_id, audit_id, endpoint_host, state, request_digest, response_digest,
           error_code, created_at, updated_at, expires_at, data_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.job_id,
        job.audit_id,
        job.endpoint_host,
        job.state,
        job.request_digest,
        job.response_digest,
        job.error_code,
        job.created_at,
        job.updated_at,
        job.expires_at,
        job.data_mode,
      );
    return {
      job_id: job.job_id,
      audit_id: job.audit_id,
      endpoint_url: job.endpoint_host ? `https://${job.endpoint_host}` : null,
      state: job.state as A2AJobRecord['state'],
      created_at: job.created_at,
      updated_at: job.updated_at,
      request_digest: job.request_digest,
      response_digest: job.response_digest,
      error_code: job.error_code,
    };
  }

  getA2AJob(jobId: string): (A2AJobRecord & { expires_at: string; data_mode: DataMode }) | null {
    const row = this.db.prepare('SELECT * FROM a2a_jobs WHERE job_id = ?').get<Record<string, unknown>>(jobId);
    if (!row) return null;
    return {
      job_id: String(row.job_id),
      audit_id: row.audit_id === null ? null : String(row.audit_id),
      endpoint_url: row.endpoint_host ? `https://${String(row.endpoint_host)}` : null,
      state: row.state as A2AJobRecord['state'],
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      request_digest: String(row.request_digest),
      response_digest: row.response_digest === null ? null : String(row.response_digest),
      error_code: row.error_code === null ? null : String(row.error_code),
      expires_at: String(row.expires_at),
      data_mode: row.data_mode as DataMode,
    };
  }

  updateA2AJob(jobId: string, state: string, updatedAt: string, fields: { response_digest?: string | null; error_code?: string | null } = {}): void {
    this.db
      .prepare('UPDATE a2a_jobs SET state = ?, updated_at = ?, response_digest = COALESCE(?, response_digest), error_code = COALESCE(?, error_code) WHERE job_id = ?')
      .run(state, updatedAt, fields.response_digest ?? null, fields.error_code ?? null, jobId);
  }

  listExpiredA2AJobs(cutoffIso: string, limit: number): A2AJobRecord[] {
    return this.db
      .prepare('SELECT * FROM a2a_jobs WHERE expires_at <= ? ORDER BY expires_at ASC, job_id ASC LIMIT ?')
      .all<Record<string, unknown>>(cutoffIso, limit)
      .map((row) => ({
        job_id: String(row.job_id),
        audit_id: row.audit_id === null ? null : String(row.audit_id),
        endpoint_url: row.endpoint_host ? `https://${String(row.endpoint_host)}` : null,
        state: row.state as A2AJobRecord['state'],
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
        request_digest: String(row.request_digest),
        response_digest: row.response_digest === null ? null : String(row.response_digest),
        error_code: row.error_code === null ? null : String(row.error_code),
      }));
  }

  deleteA2AJob(jobId: string): void {
    this.db.prepare('DELETE FROM a2a_jobs WHERE job_id = ?').run(jobId);
  }

  // ---------- workspace config ----------

  getWorkspaceConfigRow(): Record<string, unknown> | null {
    return this.db.prepare("SELECT * FROM workspace_config WHERE config_id = 'workspace'").get<Record<string, unknown>>() ?? null;
  }

  upsertWorkspaceConfig(config: WorkspaceConfig, updatedBy: string | null, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO workspace_config (config_id, llm_enabled, llm_token_cap, bitbucket_base_url,
           a2a_endpoint_url, a2a_allowed_hosts_json, updated_by, updated_at)
         VALUES ('workspace', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(config_id) DO UPDATE SET
           llm_enabled = excluded.llm_enabled,
           llm_token_cap = excluded.llm_token_cap,
           bitbucket_base_url = excluded.bitbucket_base_url,
           a2a_endpoint_url = excluded.a2a_endpoint_url,
           a2a_allowed_hosts_json = excluded.a2a_allowed_hosts_json,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        config.llm_enabled ? 1 : 0,
        config.llm_token_cap,
        config.bitbucket_base_url,
        config.a2a_endpoint_url,
        JSON.stringify(config.a2a_allowed_hosts),
        updatedBy,
        updatedAt,
      );
  }

  // ---------- seed meta ----------

  getSeedMeta(seedKey: string): SeedMeta | null {
    const row = this.db.prepare('SELECT * FROM seed_meta WHERE seed_key = ?').get<Record<string, unknown>>(seedKey);
    if (!row) return null;
    return {
      seed_key: String(row.seed_key),
      seed_version: String(row.seed_version),
      mode: row.mode as DataMode,
      completed: Number(row.completed) === 1,
      updated_at: String(row.updated_at),
    };
  }

  upsertSeedMeta(meta: SeedMeta): void {
    this.db
      .prepare(
        `INSERT INTO seed_meta (seed_key, seed_version, mode, completed, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(seed_key) DO UPDATE SET
           seed_version = excluded.seed_version,
           mode = excluded.mode,
           completed = excluded.completed,
           updated_at = excluded.updated_at`,
      )
      .run(meta.seed_key, meta.seed_version, meta.mode, meta.completed ? 1 : 0, meta.updated_at);
  }

  // ---------- counts / helpers ----------

  countRows(table: 'shards' | 'traces' | 'audit_runs' | 'overrides' | 'a2a_jobs' | 'workspace_config' | 'seed_meta'): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number }>();
    return Number(row?.n ?? 0);
  }
}

export function shardFromRow(row: Record<string, unknown>): ShardSnapshot {
  return {
    shard_id: String(row.shard_id),
    issue_key: String(row.issue_key),
    repo_slug: String(row.repo_slug),
    commit_sha: String(row.commit_sha),
    state: row.state as ShardSnapshot['state'],
    allowed_files: parseJson<string[]>(row.allowed_files_json, []),
    forbidden_files: parseJson<string[]>(row.forbidden_files_json, []),
    symbol_anchors: parseJson<string[]>(row.symbol_anchors_json, []),
    adr_constraints: parseJson<string[]>(row.adr_constraints_json, []),
    repo_token_est: Number(row.repo_token_est),
    shard_token_est: Number(row.shard_token_est),
    reduction_pct: Number(row.reduction_pct),
    shard_hash: String(row.shard_hash),
    created_at: String(row.created_at),
  };
}

export function traceFromRow(row: Record<string, unknown>): TracePayload {
  return {
    trace_id: String(row.trace_id),
    issue_key: String(row.issue_key),
    pr_id: String(row.pr_id),
    commit_sha: String(row.commit_sha),
    agent_name: String(row.agent_name),
    trace_digest: String(row.trace_digest),
    state: row.state as TracePayload['state'],
    steps: parseJson(row.steps_json, []),
    files_touched: parseJson(row.files_touched_json, []),
    tests_run: parseJson(row.tests_run_json, []),
    tokens_used: Number(row.tokens_used),
    received_at: String(row.received_at),
  };
}

export function auditFromRow(row: Record<string, unknown>): AuditRunInternal {
  return {
    audit_id: String(row.audit_id),
    issue_key: String(row.issue_key),
    pr_id: String(row.pr_id),
    commit_sha: String(row.commit_sha),
    shard_id: String(row.shard_id),
    trace_id: row.trace_id === null || row.trace_id === undefined ? null : String(row.trace_id),
    state: row.state as AuditRunInternal['state'],
    findings: parseJson(row.findings_json, []),
    brief_text: String(row.brief_text ?? ''),
    brief_source: row.brief_source as AuditRunInternal['brief_source'],
    is_latest: Number(row.is_latest) === 1,
    created_at: String(row.created_at),
    superseded_by_audit_id:
      row.superseded_by_audit_id === null || row.superseded_by_audit_id === undefined
        ? null
        : String(row.superseded_by_audit_id),
    commit_timestamp_ms: Number(row.commit_timestamp_ms ?? 0),
    commit_timestamp_source: (row.commit_timestamp_source ?? 'LIVE') as AuditRunInternal['commit_timestamp_source'],
    data_mode: (row.data_mode ?? 'FIXTURE') as DataMode,
    integrity_events_json: String(row.integrity_events_json ?? '[]'),
    integrity_hash: String(row.integrity_hash ?? ''),
  };
}

export function overrideFromRow(row: Record<string, unknown>): OverrideRequest {
  return {
    override_id: String(row.override_id),
    audit_id: String(row.audit_id),
    requested_by: String(row.requested_by),
    decided_by: row.decided_by === null || row.decided_by === undefined ? null : String(row.decided_by),
    rationale: String(row.rationale),
    state: row.state as OverrideState,
    created_at: String(row.created_at),
    decided_at: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
  };
}

export function toPublicAudit(audit: AuditRunInternal): AuditRun {
  return {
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
}

export function computeIntegrityHash(events: unknown[]): string {
  return sha256Hex(canonicalJson(events));
}

export function makeIntegrityEvent(
  previousHash: string,
  fromState: string,
  toState: string,
  at: string,
): { prev: string; from: string; to: string; at: string; hash: string } {
  const base = { prev: previousHash, from: fromState, to: toState, at };
  return { ...base, hash: sha256Hex(canonicalJson(base)) };
}

export function nowUtc(): string {
  return nowIso();
}
