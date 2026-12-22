export interface SqlRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface SqlStatement {
  run(...params: unknown[]): SqlRunResult;
  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(...params: unknown[]): T[];
}

export interface SqlDb {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
}

export const SCHEMA_TABLES = [
  'shards',
  'traces',
  'audit_runs',
  'overrides',
  'a2a_jobs',
  'workspace_config',
  'seed_meta',
] as const;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shards (
    shard_id TEXT PRIMARY KEY,
    issue_key TEXT NOT NULL,
    repo_slug TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('QUEUED','BUILDING','COMPLETED','UNANCHORED','EMPTY','FAILED')),
    allowed_files_json TEXT NOT NULL DEFAULT '[]',
    forbidden_files_json TEXT NOT NULL DEFAULT '[]',
    symbol_anchors_json TEXT NOT NULL DEFAULT '[]',
    adr_constraints_json TEXT NOT NULL DEFAULT '[]',
    repo_token_est INTEGER NOT NULL DEFAULT 0 CHECK (repo_token_est >= 0),
    shard_token_est INTEGER NOT NULL DEFAULT 0 CHECK (shard_token_est >= 0),
    reduction_pct REAL NOT NULL DEFAULT 0 CHECK (reduction_pct >= 0 AND reduction_pct <= 100),
    shard_hash TEXT NOT NULL,
    data_mode TEXT NOT NULL CHECK (data_mode IN ('LIVE','FIXTURE')),
    source_mode TEXT NOT NULL CHECK (source_mode IN ('LIVE','FIXTURE','TWG_FALLBACK')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (issue_key, repo_slug, commit_sha)
);
CREATE INDEX IF NOT EXISTS ix_shards_issue_created ON shards(issue_key, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_shards_expiry ON shards(expires_at);

CREATE TABLE IF NOT EXISTS traces (
    trace_id TEXT PRIMARY KEY,
    issue_key TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    trace_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('RECEIVED','VALIDATING','ACCEPTED','REJECTED','FAILED','SUPERSEDED')),
    steps_json TEXT NOT NULL DEFAULT '[]',
    files_touched_json TEXT NOT NULL DEFAULT '[]',
    tests_run_json TEXT NOT NULL DEFAULT '[]',
    tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
    received_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    data_mode TEXT NOT NULL CHECK (data_mode IN ('LIVE','FIXTURE')),
    UNIQUE (issue_key, pr_id, commit_sha, trace_digest)
);
CREATE INDEX IF NOT EXISTS ix_traces_issue_pr_commit ON traces(issue_key, pr_id, commit_sha, state);
CREATE INDEX IF NOT EXISTS ix_traces_expiry ON traces(expires_at);

CREATE TABLE IF NOT EXISTS audit_runs (
    audit_id TEXT PRIMARY KEY,
    issue_key TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    commit_timestamp_ms INTEGER NOT NULL DEFAULT 0,
    commit_timestamp_source TEXT NOT NULL DEFAULT 'LIVE'
        CHECK (commit_timestamp_source IN ('LIVE','FIXTURE','MISSING_ZERO')),
    shard_id TEXT NOT NULL,
    trace_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('PENDING','EVALUATING','PASSED','PASSED_WITH_WARNINGS','UNTRACED','VIOLATION_BLOCKED','OVERRIDE_APPROVED','FAILED','ABORTED','SUPERSEDED')),
    findings_json TEXT NOT NULL DEFAULT '[]',
    has_warn INTEGER NOT NULL DEFAULT 0 CHECK (has_warn IN (0,1)),
    has_block INTEGER NOT NULL DEFAULT 0 CHECK (has_block IN (0,1)),
    brief_text TEXT NOT NULL DEFAULT '',
    brief_source TEXT NOT NULL CHECK (brief_source IN ('DETERMINISTIC','FORGE_LLM','FORGE_LLM_FALLBACK')),
    is_latest INTEGER NOT NULL DEFAULT 0 CHECK (is_latest IN (0,1)),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    superseded_by_audit_id TEXT,
    data_mode TEXT NOT NULL CHECK (data_mode IN ('LIVE','FIXTURE')),
    integrity_events_json TEXT NOT NULL DEFAULT '[]',
    integrity_hash TEXT NOT NULL,
    CHECK (
        (state = 'SUPERSEDED' AND superseded_by_audit_id IS NOT NULL)
        OR (state <> 'SUPERSEDED' AND superseded_by_audit_id IS NULL)
    ),
    UNIQUE (issue_key, pr_id, commit_sha)
);
CREATE INDEX IF NOT EXISTS ix_audit_issue_pr_latest ON audit_runs(issue_key, pr_id, is_latest, commit_timestamp_ms DESC, commit_sha DESC);
CREATE INDEX IF NOT EXISTS ix_audit_created ON audit_runs(created_at);
CREATE INDEX IF NOT EXISTS ix_audit_expiry ON audit_runs(expires_at);
CREATE INDEX IF NOT EXISTS ix_audit_state_severity_created ON audit_runs(state, has_warn, has_block, created_at DESC, audit_id DESC);

CREATE TABLE IF NOT EXISTS overrides (
    override_id TEXT PRIMARY KEY,
    audit_id TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    decided_by TEXT,
    rationale TEXT NOT NULL CHECK (length(trim(rationale)) >= 12),
    state TEXT NOT NULL CHECK (state IN ('REQUESTED','APPROVED','REJECTED','EXPIRED','WITHDRAWN')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    expires_at TEXT NOT NULL,
    data_mode TEXT NOT NULL CHECK (data_mode IN ('LIVE','FIXTURE')),
    CHECK (decided_by IS NULL OR decided_by <> requested_by),
    CHECK (state <> 'APPROVED' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_overrides_audit_state ON overrides(audit_id, state, created_at);
CREATE INDEX IF NOT EXISTS ix_overrides_expiry ON overrides(expires_at, state);

CREATE TABLE IF NOT EXISTS a2a_jobs (
    job_id TEXT PRIMARY KEY,
    audit_id TEXT,
    endpoint_host TEXT,
    state TEXT NOT NULL CHECK (state IN ('DISPATCHED','STREAMING','COMPLETED','SKIPPED','FAILED','ABORTED')),
    request_digest TEXT NOT NULL,
    response_digest TEXT,
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    data_mode TEXT NOT NULL CHECK (data_mode IN ('LIVE','FIXTURE'))
);
CREATE INDEX IF NOT EXISTS ix_a2a_state_created ON a2a_jobs(state, created_at);
CREATE INDEX IF NOT EXISTS ix_a2a_expiry ON a2a_jobs(expires_at);

CREATE TABLE IF NOT EXISTS workspace_config (
    config_id TEXT PRIMARY KEY CHECK (config_id = 'workspace'),
    llm_enabled INTEGER NOT NULL DEFAULT 0 CHECK (llm_enabled IN (0,1)),
    llm_token_cap INTEGER NOT NULL DEFAULT 4096 CHECK (llm_token_cap BETWEEN 1 AND 4096),
    bitbucket_base_url TEXT NOT NULL DEFAULT 'https://api.bitbucket.org/2.0',
    a2a_endpoint_url TEXT NOT NULL DEFAULT '',
    a2a_allowed_hosts_json TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seed_meta (
    seed_key TEXT PRIMARY KEY,
    seed_version TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('FIXTURE')),
    completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0,1)),
    updated_at TEXT NOT NULL
);
`;

export function applyMigrations(db: SqlDb): void {
  db.exec(SCHEMA_SQL);
}

export function listTables(db: SqlDb): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all<{ name: string }>();
  return rows.map((row) => row.name);
}

export async function openSqliteTestDb(): Promise<SqlDb> {
  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync(':memory:');
  return {
    exec(sql: string) {
      db.exec(sql);
    },
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        run(...params: unknown[]) {
          const result = statement.run(...(params as never[]));
          return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
        },
        get<T>(...params: unknown[]) {
          return statement.get(...(params as never[])) as T | undefined;
        },
        all<T>(...params: unknown[]) {
          return statement.all(...(params as never[])) as T[];
        },
      };
    },
  };
}

export function selectSqlTestAdapter(env: Record<string, string | undefined> = process.env): 'sqlite' {
  const requested = env.CALIPER_SQL_TEST_ADAPTER;
  if (requested === undefined || requested === '') return 'sqlite';
  if (requested !== 'sqlite') {
    throw new Error(`Unsupported CALIPER_SQL_TEST_ADAPTER: ${requested}`);
  }
  return 'sqlite';
}
