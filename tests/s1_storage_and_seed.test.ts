import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FROZEN_ENUMS,
  InvalidTransitionError,
  STATE_MACHINES,
  ShardBuildState,
  assertTransition,
} from '../src/shared/enums.ts';
import { CaliperError, ERROR_CODES } from '../src/shared/errors.ts';
import { applyMigrations, listTables, openSqliteTestDb, selectSqlTestAdapter, SCHEMA_TABLES } from '../src/storage/sqlSchema.ts';
import { MemoryKvStore, Repositories } from '../src/storage/repositories.ts';
import { DEFAULT_WORKSPACE_CONFIG, getWorkspaceConfig, updateWorkspaceConfig } from '../src/config/workspaceConfig.ts';
import { SEED_KEY, seedDemoWorkspace } from '../src/fixtures/seedDemoData.ts';
import type { ShardSnapshot } from '../src/shared/types.ts';

async function freshRepos() {
  const db = await openSqliteTestDb();
  applyMigrations(db);
  const kv = new MemoryKvStore();
  const repos = new Repositories(db, kv);
  return { db, kv, repos };
}

const ADMIN = { kind: 'user' as const, accountId: 'admin-1', isSiteAdmin: true };

test('SQL schema creates seven idempotent tables and rejects unknown adapter names', async () => {
  const db = await openSqliteTestDb();
  applyMigrations(db);
  applyMigrations(db);
  const tables = listTables(db);
  for (const table of SCHEMA_TABLES) assert.ok(tables.includes(table), `missing table ${table}`);
  assert.equal(tables.length, 7);
  assert.equal(selectSqlTestAdapter({}), 'sqlite');
  assert.equal(selectSqlTestAdapter({ CALIPER_SQL_TEST_ADAPTER: 'sqlite' }), 'sqlite');
  assert.throws(() => selectSqlTestAdapter({ CALIPER_SQL_TEST_ADAPTER: 'postgres' }), /Unsupported/);
});

test('frozen enums and every legal transition work while illegal edges throw InvalidTransitionError', () => {
  assert.deepEqual(Object.keys(FROZEN_ENUMS.ShardBuildState), ['QUEUED', 'BUILDING', 'COMPLETED', 'UNANCHORED', 'EMPTY', 'FAILED']);
  for (const [machine, definition] of Object.entries(STATE_MACHINES)) {
    for (const [from, to] of definition.transitions) {
      assert.doesNotThrow(() => assertTransition(machine as never, from, to));
    }
    assert.throws(() => assertTransition(machine as never, definition.initial, 'NOT_A_STATE'), InvalidTransitionError);
  }
  assert.throws(() => assertTransition('AuditRun', 'PENDING', 'UNTRACED'), InvalidTransitionError);
  assert.throws(() => assertTransition('ShardBuild', 'COMPLETED', 'BUILDING'), InvalidTransitionError);
  assert.doesNotThrow(() => assertTransition('AuditRun', 'VIOLATION_BLOCKED', 'OVERRIDE_APPROVED'));
});

test('workspace config defaults LLM off and A2A empty, persists allowlisted settings, and rejects secrets', async () => {
  const { repos } = await freshRepos();
  const defaults = getWorkspaceConfig(repos);
  assert.equal(defaults.llm_enabled, false);
  assert.equal(defaults.llm_token_cap, DEFAULT_WORKSPACE_CONFIG.llm_token_cap);
  assert.equal(defaults.a2a_endpoint_url, '');
  const updated = updateWorkspaceConfig(
    repos,
    { llm_token_cap: 2048, bitbucket_base_url: 'https://api.bitbucket.org/2.0', a2a_allowed_hosts: ['agents.example.com'] },
    ADMIN,
    '2026-12-22T00:00:00.000Z',
  );
  assert.equal(updated.llm_token_cap, 2048);
  assert.deepEqual(updated.a2a_allowed_hosts, ['agents.example.com']);
  assert.equal(getWorkspaceConfig(repos).llm_token_cap, 2048);
  assert.throws(
    () => updateWorkspaceConfig(repos, { api_token: 'nope' }, ADMIN),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
  );
  assert.throws(
    () => updateWorkspaceConfig(repos, { llm_token_cap: 99999 }, ADMIN),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
  );
  assert.throws(
    () => updateWorkspaceConfig(repos, { llm_enabled: true }, { kind: 'app' }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
});

test('SQL repositories parameterize values, cache terminal snapshots, and never write KVS on page reads', async () => {
  const { db, kv, repos } = await freshRepos();
  const injectionKey = "CAL-1'; DROP TABLE shards; --";
  const snapshot: ShardSnapshot = {
    shard_id: 'shard_param_test',
    issue_key: injectionKey,
    repo_slug: 'demo',
    commit_sha: 'abcdef1234567',
    state: ShardBuildState.COMPLETED,
    allowed_files: ['src/a.ts'],
    forbidden_files: [],
    symbol_anchors: [],
    adr_constraints: [],
    repo_token_est: 10,
    shard_token_est: 5,
    reduction_pct: 50,
    shard_hash: 'a'.repeat(64),
    created_at: '2026-12-22T00:00:00.000Z',
  };
  await repos.saveShard(snapshot, {
    data_mode: 'FIXTURE',
    source_mode: 'FIXTURE',
    expires_at: '2027-01-21T00:00:00.000Z',
  });
  assert.equal(kv.writes, 1);
  assert.ok(listTables(db).includes('shards'));
  const found = repos.getShardByKey(injectionKey, 'demo', 'abcdef1234567');
  assert.equal(found?.shard_id, 'shard_param_test');
  for (let i = 0; i < 5; i += 1) {
    const read = await repos.getShardById('shard_param_test');
    assert.equal(read?.issue_key, injectionKey);
  }
  assert.equal(kv.writes, 1);

  const failed: ShardSnapshot = { ...snapshot, shard_id: 'shard_failed', state: ShardBuildState.FAILED, issue_key: 'CAL-2' };
  await repos.saveShard(failed, {
    data_mode: 'FIXTURE',
    source_mode: 'FIXTURE',
    expires_at: '2027-01-21T00:00:00.000Z',
  });
  assert.equal(kv.writes, 1);
});

test('fixture seeder is idempotent, restart-safe, and produces one FIXTURE shard and blocked audit', async () => {
  const { kv, repos } = await freshRepos();
  const now = '2026-12-22T00:00:00.000Z';
  const first = await seedDemoWorkspace(repos, { now });
  assert.equal(first.mode, 'FIXTURE');
  assert.equal(first.reused, false);
  assert.equal(first.shard.state, ShardBuildState.COMPLETED);
  assert.equal(first.audit.state, 'VIOLATION_BLOCKED');
  assert.ok(first.shard.allowed_files.includes('src/auth/middleware.ts'));
  assert.ok(first.shard.forbidden_files.includes('src/billing/charge.ts'));
  assert.equal(first.shard.shard_hash.length, 64);
  assert.ok(first.audit.findings.some((f) => f.code === 'FORBIDDEN_TEAM_BOUNDARY'));
  assert.ok(first.audit.findings.some((f) => f.code === 'REPEATED_TOOL_FAILURE'));
  assert.ok(first.audit.findings.some((f) => f.code === 'CODE_CHANGED_WITHOUT_TESTS'));
  assert.equal(first.counts.shards, 1);
  assert.equal(first.counts.audits, 1);
  assert.equal(first.counts.traces, 5);
  assert.equal(first.counts.a2a_jobs, 1);
  assert.equal(first.counts.workspace_config, 1);
  assert.equal(first.counts.seed_meta, 1);
  const writes = kv.writes;
  const second = await seedDemoWorkspace(repos, { now });
  assert.equal(second.reused, true);
  assert.deepEqual(second.counts, first.counts);
  assert.equal(second.shard_id, first.shard_id);
  assert.equal(second.audit_id, first.audit_id);
  assert.equal(kv.writes, writes);
  const shard = await repos.getShardById(first.shard_id);
  assert.equal(shard?.shard_id, first.shard_id);
  assert.equal(kv.writes, writes);
});

test('fixture seeder leaves completion marker false on injected failure and retry reconciles', async () => {
  const { repos } = await freshRepos();
  const now = '2026-12-22T00:00:00.000Z';
  await assert.rejects(
    () => seedDemoWorkspace(repos, { now, failAt: 'audit' }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.STORAGE_ERROR,
  );
  assert.equal(repos.getSeedMeta(SEED_KEY)?.completed, false);
  const recovered = await seedDemoWorkspace(repos, { now });
  assert.equal(recovered.reused, false);
  assert.equal(repos.getSeedMeta(SEED_KEY)?.completed, true);
  assert.equal(repos.countRows('shards'), 1);
  assert.equal(repos.countRows('audit_runs'), 1);
  assert.equal(recovered.audit.state, 'VIOLATION_BLOCKED');
});
