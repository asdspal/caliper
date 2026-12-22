import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, openSqliteTestDb } from '../src/storage/sqlSchema.ts';
import { MemoryKvStore, Repositories } from '../src/storage/repositories.ts';
import {
  getIssuePanelData,
  getPrAuditGlance,
  requestOverride,
  decideOverride,
  getAdminDiagnostics,
  updateWorkspaceConfig,
  seedFixtureWorkspace,
  createUiResolverHandlers,
  uiResolvers,
} from '../src/ui/resolvers.ts';
import { getWorkspaceConfig } from '../src/config/workspaceConfig.ts';
import { FROZEN_ENUMS } from '../src/shared/enums.ts';
import { STATE_BADGE_META, getStateBadgeMeta } from '../src/ui/components/stateBadgeData.ts';
import { CaliperError, ERROR_CODES } from '../src/shared/errors.ts';

const USER = { kind: 'user' as const, accountId: 'user-1' };
const ADMIN = { kind: 'user' as const, accountId: 'admin-1', isSiteAdmin: true };
const OTHER_ADMIN = { kind: 'user' as const, accountId: 'admin-2', isSiteAdmin: true };
const NOW = '2026-12-22T00:00:00.000Z';
const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function setup() {
  const db = await openSqliteTestDb();
  applyMigrations(db);
  const kv = new MemoryKvStore();
  const repos = new Repositories(db, kv);
  const deps = {
    repos,
    dataMode: 'FIXTURE' as const,
    now: NOW,
    auth: {
      canViewIssue: (accountId: string, issueKey: string) =>
        (accountId === 'user-1' || accountId === 'admin-1' || accountId === 'admin-2') && issueKey !== 'DENIED-1',
      isSiteAdmin: (accountId: string) => accountId === 'admin-1' || accountId === 'admin-2',
      isProjectAdmin: (accountId: string) => accountId === 'admin-1' || accountId === 'admin-2',
    },
  };
  return { repos, kv, deps };
}

test('UI resolvers seed fixture, return mode-labeled issue and PR views, and separate source fallbacks', async () => {
  const { deps } = await setup();
  await assert.rejects(
    () => seedFixtureWorkspace({}, USER, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  const first = await seedFixtureWorkspace({}, ADMIN, deps as never);
  assert.equal(first.mode, 'FIXTURE');
  assert.equal(first.result.counts.audits, 1);
  const second = await seedFixtureWorkspace({}, ADMIN, deps as never);
  assert.deepEqual(second.result.counts, first.result.counts);

  const panel = await getIssuePanelData({ issue_key: 'CAL-104' }, USER, deps as never);
  assert.equal(panel.data_mode, 'FIXTURE');
  assert.equal(panel.source_mode, 'FIXTURE');
  assert.deepEqual(panel.service_fallbacks, []);
  assert.equal(panel.shard?.state, 'COMPLETED');
  assert.equal(panel.anchor.label, 'ANCHORED');
  assert.ok(panel.metrics && panel.metrics.repo_token_est > panel.metrics.shard_token_est);
  assert.equal(panel.latest_audit?.state, 'VIOLATION_BLOCKED');
  assert.equal(panel.trace_summary?.state, 'ACCEPTED');
  assert.ok(panel.shard?.allowed_files.includes('src/auth/middleware.ts'));

  const fallbackPanel = await getIssuePanelData({ issue_key: 'CAL-104' }, USER, {
    ...deps,
    sourceMode: 'TWG_FALLBACK',
    serviceFallbacks: ['TWG_FALLBACK', 'DEV_FALLBACK'],
  } as never);
  assert.equal(fallbackPanel.data_mode, 'FIXTURE');
  assert.equal(fallbackPanel.source_mode, 'TWG_FALLBACK');
  assert.deepEqual(fallbackPanel.service_fallbacks, ['TWG_FALLBACK', 'DEV_FALLBACK']);

  await assert.rejects(
    () => getIssuePanelData({ issue_key: 'DENIED-1' }, USER, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  await assert.rejects(
    () => getIssuePanelData({ issue_key: '' }, USER, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
  );

  const glance = await getPrAuditGlance({ issue_key: 'CAL-104', pr_id: '84' }, USER, deps as never);
  assert.equal(glance.data_mode, 'FIXTURE');
  assert.equal(glance.audit?.state, 'VIOLATION_BLOCKED');
  assert.ok(glance.boundary_findings.some((f) => f.code === 'FORBIDDEN_TEAM_BOUNDARY'));
  assert.ok(glance.loop_findings.some((f) => f.code === 'REPEATED_TOOL_FAILURE'));
  assert.equal(glance.brief_source, 'DETERMINISTIC');
  assert.equal(glance.override_eligible, true);
  const emptyGlance = await getPrAuditGlance({ issue_key: 'CAL-104', pr_id: '999' }, USER, deps as never);
  assert.equal(emptyGlance.audit, null);
  assert.equal(emptyGlance.override_eligible, false);

  const handlers = createUiResolverHandlers(deps as never);
  assert.equal(typeof handlers.getIssuePanelData, 'function');
  assert.equal(uiResolvers.seedFixtureWorkspace, seedFixtureWorkspace);
});

test('override resolver validates rationale, blocks self-approval, and records named approval', async () => {
  const { deps } = await setup();
  const seeded = await seedFixtureWorkspace({}, ADMIN, deps as never);
  const auditId = seeded.result.audit_id;
  await assert.rejects(
    () => requestOverride({ audit_id: auditId, rationale: 'short' }, USER, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
  );
  const requested = await requestOverride(
    { audit_id: auditId, rationale: 'Legacy migration is approved for this release by the owning team.' },
    USER,
    deps as never,
  );
  assert.equal(requested.pending, true);
  assert.equal(requested.override.state, 'REQUESTED');

  await assert.rejects(
    () => decideOverride({ override_id: requested.override.override_id, decision: 'APPROVED', rationale: 'self' }, USER, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  const decided = await decideOverride(
    { override_id: requested.override.override_id, decision: 'APPROVED', rationale: 'Reviewed and approved by project admin.' },
    OTHER_ADMIN,
    deps as never,
  );
  assert.equal(decided.audit.state, 'OVERRIDE_APPROVED');
  assert.deepEqual(decided.audit.findings, seeded.result.audit.findings);
  assert.equal(decided.override_id, requested.override.override_id);

  const { deps: deps2 } = await setup();
  const seeded2 = await seedFixtureWorkspace({}, ADMIN, deps2 as never);
  const selfRequest = await requestOverride(
    { audit_id: seeded2.result.audit_id, rationale: 'Admin requests an override on their own blocked audit.' },
    ADMIN,
    deps2 as never,
  );
  await assert.rejects(
    () => decideOverride({ override_id: selfRequest.override.override_id, decision: 'APPROVED', rationale: 'self approve' }, ADMIN, deps2 as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
});

test('admin diagnostics and config updates require site admin and never echo secrets', async () => {
  const { deps, repos } = await setup();
  await assert.rejects(
    () => getAdminDiagnostics({}, USER, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  await assert.rejects(
    () => updateWorkspaceConfig({ llm_enabled: true }, USER, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  await seedFixtureWorkspace({}, ADMIN, deps as never);
  const diagnostics = await getAdminDiagnostics({}, ADMIN, deps as never);
  assert.equal(diagnostics.data_mode, 'FIXTURE');
  assert.equal(diagnostics.config.llm_enabled, false);
  assert.equal(diagnostics.config.a2a_endpoint_url, '');
  assert.equal(diagnostics.j4_missing_trace.deadline_hours, 24);
  assert.equal(diagnostics.j4_missing_trace.batch_cap, 100);
  assert.equal(diagnostics.j3_retention.policy_authorized, false);
  assert.equal(diagnostics.j3_retention.retention_days, 30);
  assert.equal(diagnostics.seed?.completed, true);
  assert.ok(diagnostics.health_codes.includes('LLM_DISABLED_DEFAULT'));
  assert.ok(diagnostics.health_codes.includes('A2A_SKIPPED_DEFAULT'));
  assert.ok(!JSON.stringify(diagnostics).toLowerCase().includes('secret'));

  const updated = await updateWorkspaceConfig(
    { llm_enabled: true, llm_token_cap: 2048, a2a_endpoint_url: 'https://agents.example.com/a2a', a2a_allowed_hosts: ['agents.example.com'] },
    ADMIN,
    deps as never,
  );
  assert.equal(updated.config.llm_enabled, true);
  assert.equal(getWorkspaceConfig(repos).llm_token_cap, 2048);
  await assert.rejects(
    () => updateWorkspaceConfig({ api_token: 'should-not-persist' }, ADMIN, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
  );
});

test('StateBadge covers every frozen state with text and symbol and UI files expose required controls', () => {
  for (const [group, values] of Object.entries(FROZEN_ENUMS)) {
    for (const state of Object.values(values)) {
      const meta = getStateBadgeMeta(state);
      assert.ok(meta.symbol.length > 0, `${group}.${state} missing symbol`);
      assert.ok(meta.label.length > 0, `${group}.${state} missing label`);
      assert.ok(STATE_BADGE_META[state], `${group}.${state} missing metadata`);
    }
  }
  const badge = readFileSync(join(ROOT, 'src/ui/components/StateBadge.tsx'), 'utf8');
  assert.ok(!badge.includes('<span'), 'UI Kit 2 must not render raw HTML <span>');
  assert.ok(badge.includes('meta.label'));
  assert.ok(badge.includes('meta.symbol'));

  const issuePanel = readFileSync(join(ROOT, 'src/ui/JiraIssuePanel.tsx'), 'utf8');
  for (const token of ['rovo', 'Refresh shard', 'Ask @Caliper', 'UNANCHORED', 'reduction_pct', 'StateBadge']) {
    assert.ok(issuePanel.includes(token), `JiraIssuePanel missing ${token}`);
  }
  const glance = readFileSync(join(ROOT, 'src/ui/PrAuditGlance.tsx'), 'utf8');
  for (const token of ['Request override', 'Approve override', 'Reject override', 'Brief source', '12', 'StateBadge']) {
    assert.ok(glance.includes(token), `PrAuditGlance missing ${token}`);
  }
  const admin = readFileSync(join(ROOT, 'src/ui/AdminPage.tsx'), 'utf8');
  for (const token of ['Seed sample project', 'LLM', 'J3', 'J4', 'Site administrator', 'a2a_endpoint_url', 'bitbucket_base_url', 'StateBadge']) {
    assert.ok(admin.includes(token), `AdminPage missing ${token}`);
  }
});

test('release evidence gate fails closed on missing artifacts and accepts complete passing evidence', () => {
  const script = join(ROOT, 'scripts/verify_conformance.mjs');
  const base = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(base.status, 0, base.stdout + base.stderr);
  assert.equal(JSON.parse(base.stdout).status, 'pass');

  const emptyDir = mkdtempSync(join(tmpdir(), 'caliper-evidence-empty-'));
  const missing = spawnSync(process.execPath, [script, '--release-gate', '--evidence-dir', emptyDir], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.ok(missing.stdout.includes('EVIDENCE_INDEX_MISSING'));

  const dir = mkdtempSync(join(tmpdir(), 'caliper-evidence-complete-'));
  const artifacts = [
    'suite_s1',
    'suite_s2',
    'suite_s3',
    'suite_s4',
    'suite_s5',
    'suite_s6',
    'spk_01',
    'spk_02',
    'spk_03',
    'spk_04',
    'spk_05',
    'spk_06',
    'spk_07',
    'spk_08',
    'spk_09',
    'deployment',
    'a11y_rendered',
    'a11y_manual',
  ];
  const index: { artifacts: Record<string, { status: string; file: string }> } = { artifacts: {} };
  for (const key of artifacts) {
    const file = `${key}.txt`;
    writeFileSync(join(dir, file), 'PASS\n');
    index.artifacts[key] = { status: 'PASS', file };
  }
  writeFileSync(join(dir, 'index.json'), JSON.stringify(index));
  const complete = spawnSync(process.execPath, [script, '--release-gate', '--evidence-dir', dir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(complete.status, 0, complete.stdout + complete.stderr);
  assert.equal(JSON.parse(complete.stdout).status, 'pass');

  const partial = spawnSync(
    process.execPath,
    [script, '--release-gate', '--evidence-dir', join(dir, 'missing')],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.notEqual(partial.status, 0);
  void mkdirSync;
});
