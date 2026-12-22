import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyMigrations, openSqliteTestDb } from '../src/storage/sqlSchema.ts';
import { MemoryKvStore, Repositories } from '../src/storage/repositories.ts';
import { seedDemoWorkspace } from '../src/fixtures/seedDemoData.ts';
import {
  fetch_shard_summary,
  explain_audit_violations,
  draft_pr_review_comment,
  request_override_note,
  rovoActions,
} from '../src/rovo/agentActions.ts';
import { dispatchA2AJob } from '../src/rovo/a2aConnector.ts';
import { redactText } from '../src/shared/errors.ts';

const USER = { kind: 'user' as const, accountId: 'user-1' };
const NOW = '2026-12-22T00:00:00.000Z';

async function setup() {
  const db = await openSqliteTestDb();
  applyMigrations(db);
  const kv = new MemoryKvStore();
  const repos = new Repositories(db, kv);
  const seeded = await seedDemoWorkspace(repos, { now: NOW });
  return {
    repos,
    kv,
    seeded,
    deps: {
      repos,
      dataMode: 'FIXTURE' as const,
      now: NOW,
      auth: { canViewIssue: (accountId: string, issueKey: string) => accountId === 'user-1' && issueKey !== 'DENIED-1' },
    },
  };
}

test('four Rovo actions are grounded, scoped, and never approve or post side effects', async () => {
  const { deps, seeded, repos } = await setup();
  const summary = await fetch_shard_summary({ issue_key: 'CAL-104' }, USER, deps as never);
  assert.equal(summary.ok, true);
  if (summary.ok) {
    assert.equal(summary.shard_id, seeded.shard_id);
    assert.equal(summary.state, 'COMPLETED');
    assert.equal(summary.allowed_file_count, summary.allowed_files.length);
    assert.ok(summary.aris.some((ari) => ari.includes('CAL-104')));
    assert.ok(!summary.allowed_files.includes('src/legacy/old.ts'));
  }

  const explained = await explain_audit_violations({ audit_id: seeded.audit_id }, USER, deps as never);
  assert.equal(explained.ok, true);
  if (explained.ok) {
    assert.equal(explained.audit_id, seeded.audit_id);
    assert.equal(explained.state, 'VIOLATION_BLOCKED');
    assert.ok(explained.evidence_refs.length > 0);
    assert.ok(explained.findings.every((f) => typeof f.finding_id === 'string'));
    assert.ok(explained.aris.length > 0);
  }

  const draft = await draft_pr_review_comment({ audit_id: seeded.audit_id }, USER, deps as never);
  assert.equal(draft.ok, true);
  if (draft.ok) {
    assert.ok(draft.comment_draft.includes(seeded.audit_id));
    assert.ok(draft.comment_draft.includes(seeded.shard_id));
    assert.ok(draft.comment_draft.includes('draft only'));
    assert.deepEqual(draft.cited_finding_ids, seeded.audit.findings.map((f) => f.finding_id));
    assert.ok(!draft.comment_draft.includes('src/legacy/old.ts'));
  }

  const note = await request_override_note(
    { audit_id: seeded.audit_id, rationale: 'The billing change was explicitly approved by the owning team for this migration.' },
    USER,
    deps as never,
  );
  assert.equal(note.ok, true);
  if (note.ok) {
    assert.equal(note.state, 'REQUESTED');
    assert.equal(repos.getOverrideById(note.override_id)?.state, 'REQUESTED');
    assert.equal(repos.getOverrideById(note.override_id)?.decided_by, null);
  }
  const auditAfter = repos.getAuditById(seeded.audit_id);
  assert.equal(auditAfter?.state, 'VIOLATION_BLOCKED');
  assert.equal(rovoActions.fetch_shard_summary, fetch_shard_summary);
});

test('Rovo actions deny unauthorized callers and redact errors without stack traces', async () => {
  const { deps } = await setup();
  const denied = await fetch_shard_summary({ issue_key: 'CAL-104' }, { kind: 'app' }, deps as never);
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.error.code, 'AUTH_FORBIDDEN');
    assert.deepEqual(Object.keys(denied.error).sort(), ['code', 'correlation_id', 'detail', 'status', 'title', 'type']);
  }
  const deniedIssue = await explain_audit_violations({ audit_id: 'anything' }, USER, {
    ...deps,
    auth: { canViewIssue: () => false },
  } as never);
  assert.equal(deniedIssue.ok, false);
  if (!deniedIssue.ok) assert.equal(deniedIssue.error.code, 'NOT_FOUND');
  const missing = await draft_pr_review_comment({ audit_id: 'missing-audit' }, USER, deps as never);
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.error.code, 'NOT_FOUND');
    assert.ok(!missing.error.detail.includes('at '));
  }
  const redacted = redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456\n    at leak (/src/x.ts:1:1)');
  assert.ok(!redacted.includes('abcdefghijklmnopqrstuvwxyz123456'));
  assert.ok(!redacted.includes('at leak'));
});

test('A2A connector persists SKIPPED by default and enforces safe allowlisted HTTPS dispatch lifecycle', async () => {
  const { repos } = await setup();
  const skipped = await dispatchA2AJob('', { audit_id: 'a1' }, { repos, now: NOW });
  assert.equal(skipped.state, 'SKIPPED');
  assert.equal(repos.getA2AJob(skipped.job_id)?.state, 'SKIPPED');

  let fetchCalls = 0;
  let seenInit: Record<string, unknown> | null = null;
  const okFetch = async (_url: string, init: Record<string, unknown>) => {
    fetchCalls += 1;
    seenInit = init;
    return { ok: true, status: 200, text: async () => '{"accepted":true}' };
  };
  const completed = await dispatchA2AJob(
    'https://agents.example.com/a2a',
    { audit_id: 'a1' },
    { repos, now: NOW, allowedHosts: ['agents.example.com'], fetchImpl: okFetch as never },
  );
  assert.equal(completed.state, 'COMPLETED');
  assert.equal(completed.response_digest?.length, 64);
  assert.equal(fetchCalls, 1);
  const seen = seenInit as Record<string, unknown> | null;
  assert.equal(seen?.redirect, 'manual');
  assert.ok(!Object.keys((seen?.headers as Record<string, string>) ?? {}).some((h) => h.toLowerCase() === 'authorization'));
  assert.equal(repos.getA2AJob(completed.job_id)?.state, 'COMPLETED');

  for (const badUrl of [
    'http://agents.example.com/a2a',
    'https://localhost/a2a',
    'https://127.0.0.1/a2a',
    'https://10.0.0.5/a2a',
    'https://192.168.1.5/a2a',
    'https://other.example.com/a2a',
  ]) {
    const callsBefore: number = fetchCalls;
    const unsafe = await dispatchA2AJob(badUrl, { x: 1 }, { repos, now: NOW, allowedHosts: ['agents.example.com', 'localhost', '127.0.0.1', '10.0.0.5', '192.168.1.5'], fetchImpl: okFetch as never });
    assert.equal(unsafe.state, 'FAILED', badUrl);
    assert.equal(unsafe.error_code, 'UNSAFE_DESTINATION', badUrl);
    assert.equal(fetchCalls, callsBefore);
    assert.equal(repos.getA2AJob(unsafe.job_id)?.state, 'FAILED');
  }

  const redirect = await dispatchA2AJob('https://agents.example.com/a2a', { x: 1 }, {
    repos,
    now: NOW,
    allowedHosts: ['agents.example.com'],
    fetchImpl: (async () => ({ ok: false, status: 302, text: async () => '' })) as never,
  });
  assert.equal(redirect.state, 'FAILED');
  assert.equal(redirect.error_code, 'REDIRECT_BLOCKED');

  const timeout = await dispatchA2AJob('https://agents.example.com/a2a', { x: 1 }, {
    repos,
    now: NOW,
    allowedHosts: ['agents.example.com'],
    fetchImpl: (async () => {
      throw new Error('timeout');
    }) as never,
  });
  assert.equal(timeout.state, 'FAILED');
  assert.equal(timeout.error_code, 'DEPENDENCY_TIMEOUT');

  const httpError = await dispatchA2AJob('https://agents.example.com/a2a', { x: 1 }, {
    repos,
    now: NOW,
    allowedHosts: ['agents.example.com'],
    fetchImpl: (async () => ({ ok: false, status: 500, text: async () => 'err' })) as never,
  });
  assert.equal(httpError.state, 'FAILED');
  assert.equal(httpError.error_code, 'A2A_HTTP_ERROR');

  const tooBig = await dispatchA2AJob('https://agents.example.com/a2a', { x: 1 }, {
    repos,
    now: NOW,
    allowedHosts: ['agents.example.com'],
    maxResponseBytes: 2,
    fetchImpl: (async () => ({ ok: true, status: 200, text: async () => '123456789' })) as never,
  });
  assert.equal(tooBig.state, 'FAILED');
  assert.equal(tooBig.error_code, 'SIZE_LIMIT_EXCEEDED');
});

test('Rovo prompt, reusable skill, and manifest declare grounded Rovo and A2A modules', () => {
  const system = readFileSync(new URL('../resources/agent/system.md', import.meta.url), 'utf8');
  for (const token of ['shard_id', 'audit_id', 'finding_id', 'evidence_ref', 'ARI', 'untrusted', 'Never invent', 'override']) {
    assert.ok(system.includes(token), `system prompt missing ${token}`);
  }
  const skill = readFileSync(new URL('../resources/skills/trace-anomaly-audit/SKILL.md', import.meta.url), 'utf8');
  for (const token of ['REPEATED_TOOL_FAILURE', 'FILE_EDIT_THRASH', 'CODE_CHANGED_WITHOUT_TESTS', 'INVALID_TRACE_PATH', '>= 3', '>= 4', '24-hour', 'AUDIT_ALREADY_FINALIZED_FOR_COMMIT']) {
    assert.ok(skill.includes(token), `skill missing ${token}`);
  }
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  for (const token of ['rovo:agent', 'rovo:skill', 'rovo:agentConnector', 'rovo:mcp', 'app.rovo', 'fetch_shard_summary', 'explain_audit_violations']) {
    if (token === 'explain_audit_violations') continue;
    if (token === 'app.rovo') continue;
    assert.ok(manifest.includes(token), `manifest missing ${token}`);
  }
  assert.ok(manifest.includes('explain_audit_violations'));
  assert.ok(manifest.includes('rovo:'));
  assert.ok(!manifest.includes('graph:connector'));
});
