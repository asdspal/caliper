import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyMigrations, openSqliteTestDb } from '../src/storage/sqlSchema.ts';
import { MemoryKvStore, Repositories } from '../src/storage/repositories.ts';
import {
  get_task_code_shard,
  submit_execution_trace,
  audit_pr_against_shard,
  get_audit_brief,
  list_violation_events,
  mcpHandlers,
} from '../src/mcp/handlers.ts';
import { parseToolInput, TOOL_SCHEMAS, TraceInputSchema } from '../src/mcp/schemas.ts';
import { assertAsUserAccess } from '../src/mcp/authGuard.ts';
import { redactText, toProblem, CaliperError, ERROR_CODES } from '../src/shared/errors.ts';
import { FIXTURE_TRACES, FIXTURE_COMMIT_SHA } from '../src/fixtures/seedDemoData.ts';

const USER = { kind: 'user' as const, accountId: 'user-1' };
const NOW = '2026-12-22T00:00:00.000Z';

async function setup() {
  const db = await openSqliteTestDb();
  applyMigrations(db);
  const kv = new MemoryKvStore();
  const repos = new Repositories(db, kv);
  return {
    repos,
    kv,
    deps: {
      repos,
      dataMode: 'FIXTURE' as const,
      now: NOW,
      auth: { canViewIssue: (accountId: string, issueKey: string) => accountId === 'user-1' && issueKey !== 'DENIED-1' },
    },
  };
}

test('MCP schemas reject malformed inputs and every handler returns typed Problem envelopes', async () => {
  const { deps } = await setup();
  for (const schema of Object.values(TOOL_SCHEMAS)) {
    assert.throws(
      () => parseToolInput(schema.input as never, { bad: true }),
      (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
    );
  }
  assert.throws(() => parseToolInput(TraceInputSchema, { ...(FIXTURE_TRACES.passing as Record<string, unknown>), tool_calls: [] }), /Unrecognized key|Unexpected field/);
  const cases: Array<[string, (args: unknown, ctx: unknown, deps: unknown) => Promise<{ ok: boolean; status: number; body: unknown }>]> = [
    ['get_task_code_shard', get_task_code_shard as never],
    ['submit_execution_trace', submit_execution_trace as never],
    ['audit_pr_against_shard', audit_pr_against_shard as never],
    ['get_audit_brief', get_audit_brief as never],
    ['list_violation_events', list_violation_events as never],
  ];
  for (const [, handler] of cases) {
    const result = await handler({ bad: true }, USER, deps as never);
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    const body = result.body as unknown as Record<string, unknown>;
    assert.equal(body.code, 'INVALID_ARGUMENT');
    assert.ok(typeof body.correlation_id === 'string');
    assert.ok(!('shard' in body) && !('findings' in body));
  }
});

test('auth guard rejects missing accountId, app identity, and inaccessible issues without data', async () => {
  const { deps } = await setup();
  for (const ctx of [{ kind: 'app' }, { kind: 'anonymous' }, { kind: 'user', accountId: '' }, { kind: 'webhook', installationId: 'i', eventId: 'e' }]) {
    const result = await get_task_code_shard({ issue_key: 'CAL-104', commit_sha: FIXTURE_COMMIT_SHA }, ctx as never, deps as never);
    assert.equal(result.ok, false);
    assert.equal(result.status, 403);
    assert.equal((result.body as unknown as Record<string, unknown>).code, 'AUTH_FORBIDDEN');
    assert.deepEqual(Object.keys(result.body as object).sort(), ['code', 'correlation_id', 'detail', 'status', 'title', 'type']);
  }
  const denied = await get_task_code_shard({ issue_key: 'DENIED-1' }, USER, deps as never);
  assert.equal(denied.status, 403);
  assert.ok(!('shard_id' in (denied.body as object)));
  await assert.rejects(
    () => assertAsUserAccess({ kind: 'app' }, 'CAL-104'),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
});

test('MCP shard, trace, audit, brief, and violation handlers return validated canonical results and idempotent replay', async () => {
  const { deps, repos } = await setup();
  const shardResult = await get_task_code_shard({ issue_key: 'CAL-104', commit_sha: FIXTURE_COMMIT_SHA }, USER, deps as never);
  assert.equal(shardResult.ok, true);
  if (shardResult.ok) {
    const shard = shardResult.body as Record<string, unknown>;
    assert.equal(shard.state, 'COMPLETED');
    assert.equal(String(shard.shard_hash).length, 64);
    assert.ok(Array.isArray(shard.allowed_files));
  }

  const traceResult = await submit_execution_trace(FIXTURE_TRACES.violation, USER, deps as never);
  assert.equal(traceResult.ok, true);
  if (!traceResult.ok) return;
  const first = traceResult.body as Record<string, unknown>;
  assert.equal(first.state, 'VIOLATION_BLOCKED');
  assert.ok(Array.isArray(first.findings));
  const replay = await submit_execution_trace(FIXTURE_TRACES.violation, USER, deps as never);
  assert.equal(replay.ok, true);
  if (replay.ok) {
    const second = replay.body as Record<string, unknown>;
    assert.equal(second.trace_id, first.trace_id);
    assert.equal(second.audit_id, first.audit_id);
  }

  const late = await submit_execution_trace(
    {
      issue_key: 'CAL-104',
      pr_id: '84',
      commit_sha: FIXTURE_COMMIT_SHA,
      agent_name: 'agent',
      steps: [{ step_idx: 0, tool: 'edit_file', target_path: 'src/auth/middleware.ts', status: 'OK', error_code: null, tokens: 1 }],
      files_touched: ['src/auth/middleware.ts'],
      tests_run: ['npm test'],
      tokens_used: 1,
    },
    USER,
    deps as never,
  );
  assert.equal(late.ok, false);
  assert.equal(late.status, 409);
  const conflict = late.body as unknown as Record<string, unknown>;
  assert.equal(conflict.code, 'AUDIT_ALREADY_FINALIZED_FOR_COMMIT');
  assert.equal((conflict.existing_audit as Record<string, unknown>).audit_id, first.audit_id);
  assert.equal((conflict.existing_audit as Record<string, unknown>).state, 'VIOLATION_BLOCKED');

  const auditResult = await audit_pr_against_shard(
    { issue_key: 'CAL-104', pr_id: '77', commit_sha: 'abcdef1234567', changed_files: ['src/auth/middleware.ts'] },
    USER,
    deps as never,
  );
  assert.equal(auditResult.ok, true);
  if (auditResult.ok) {
    const audit = auditResult.body as Record<string, unknown>;
    assert.equal(audit.state, 'EVALUATING');
    assert.equal(audit.is_latest, true);
  }
  const briefNow = await get_audit_brief({ issue_key: 'CAL-104', pr_id: '77' }, USER, deps as never);
  assert.equal(briefNow.ok, true);
  if (briefNow.ok) assert.equal((briefNow.body as Record<string, unknown>).state, 'EVALUATING');
  const laterDeps = { ...deps, now: '2026-12-23T01:00:00.000Z' };
  const briefLater = await get_audit_brief({ issue_key: 'CAL-104', pr_id: '77' }, USER, laterDeps as never);
  assert.equal(briefLater.ok, true);
  if (briefLater.ok) assert.equal((briefLater.body as Record<string, unknown>).state, 'UNTRACED');

  const violations = await list_violation_events({ issue_key: 'CAL-104', severity: 'BLOCK', limit: 25 }, USER, deps as never);
  assert.equal(violations.ok, true);
  if (violations.ok) {
    const body = violations.body as { events: Array<Record<string, unknown>>; next_cursor: string | null };
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0].audit_id, first.audit_id);
    assert.equal(body.next_cursor, null);
  }
  const missingBrief = await get_audit_brief({ issue_key: 'CAL-104', pr_id: 'missing' }, USER, deps as never);
  assert.equal(missingBrief.ok, false);
  assert.equal(missingBrief.status, 404);
  assert.equal(mcpHandlers.get_task_code_shard, get_task_code_shard);
  assert.ok(repos.countRows('audit_runs') >= 1);
});

test('MCP skill documentation matches tool schemas and redaction strips secrets and stack traces', () => {
  const skill = readFileSync(new URL('../skills/caliper-mcp/SKILL.md', import.meta.url), 'utf8');
  for (const token of [
    'get_task_code_shard',
    'submit_execution_trace',
    'audit_pr_against_shard',
    'get_audit_brief',
    'list_violation_events',
    'issue_key',
    'pr_id',
    'commit_sha',
    'steps',
    'files_touched',
    'tests_run',
    'tokens_used',
    'AUTH_FORBIDDEN',
    'AUDIT_ALREADY_FINALIZED_FOR_COMMIT',
    'SPK-03',
  ]) {
    assert.ok(skill.includes(token), `skill missing ${token}`);
  }
  assert.ok(skill.includes('principal.accountId'));
  const redacted = redactText('failed with Bearer abcdefghijklmnopqrstuvwxyz123456 token=supersecret\n    at secret (/tmp/x.ts:1:1)');
  assert.ok(!redacted.includes('abcdefghijklmnopqrstuvwxyz123456'));
  assert.ok(!redacted.includes('supersecret'));
  assert.ok(!redacted.includes('at secret'));
  const problem = toProblem(new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'token=supersecret'));
  assert.ok(!problem.detail.includes('supersecret'));
  assert.equal(problem.correlation_id.length > 0, true);
});

test(
  'external MCP authorized and denied replay',
  { skip: !process.env.CALIPER_MCP_BASE_URL || !process.env.CALIPER_MCP_TEST_ISSUE_KEY },
  async () => {
    const baseUrl = process.env.CALIPER_MCP_BASE_URL as string;
    const issueKey = process.env.CALIPER_MCP_TEST_ISSUE_KEY as string;
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/mcp/tools/get_task_code_shard?issue_key=${encodeURIComponent(issueKey)}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    assert.equal(response.status === 200 || response.status === 401 || response.status === 403, true);
  },
);
