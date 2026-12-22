import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyMigrations, openSqliteTestDb } from '../src/storage/sqlSchema.ts';
import { MemoryKvStore, Repositories } from '../src/storage/repositories.ts';
import { normalizeTrace, normalizeTraceDetailed, mapToolCallsToSteps } from '../src/relatetrace/normalizer.ts';
import { detectTraceAnomalies } from '../src/relatetrace/loopDetector.ts';
import { diffTraceAgainstShard, classifyTouchedPaths, makeFinding } from '../src/relatetrace/boundaryDiff.ts';
import { evaluateAudit, countFindings, synthesizeBrief } from '../src/audit/auditEngine.ts';
import { enhanceBrief, isWordingOnly } from '../src/audit/llmBriefAdapter.ts';
import { requestOverride, decideOverride, expireStaleOverrides } from '../src/audit/overrideService.ts';
import {
  createAuditIfAbsent,
  submitExecutionTrace,
  auditPrAgainstShard,
  reconcileMissingTraces,
  cleanupRetention,
  getAuditBrief,
  listViolationEvents,
} from '../src/audit/auditService.ts';
import { seedDemoWorkspace, FIXTURE_COMMIT_SHA, FIXTURE_ISSUE_KEY, FIXTURE_PR_ID, FIXTURE_DEMO, FIXTURE_TRACES } from '../src/fixtures/seedDemoData.ts';
import { buildOrGetShard } from '../src/reposhard/shardService.ts';
import { buildDependencyGraph } from '../src/reposhard/graphBuilder.ts';
import { sliceShard } from '../src/reposhard/slicer.ts';
import { CaliperError, ERROR_CODES } from '../src/shared/errors.ts';
import { BriefSource, FindingSeverity, OverrideState } from '../src/shared/enums.ts';
import type { AuditFinding, ShardSnapshot, TracePayload, TraceStep } from '../src/shared/types.ts';

const USER = { kind: 'user' as const, accountId: 'user-1' };
const REVIEWER = { kind: 'user' as const, accountId: 'reviewer-1', isSiteAdmin: true };
const NOW = '2026-12-22T00:00:00.000Z';

async function freshRepos() {
  const db = await openSqliteTestDb();
  applyMigrations(db);
  const kv = new MemoryKvStore();
  return { repos: new Repositories(db, kv), kv };
}

function shardFixture(overrides: Partial<ShardSnapshot> = {}): ShardSnapshot {
  const graph = buildDependencyGraph(FIXTURE_DEMO.files, {
    repo_slug: FIXTURE_DEMO.repo_slug,
    issue_key: FIXTURE_ISSUE_KEY,
    commit_sha: FIXTURE_COMMIT_SHA,
    issue_metadata: FIXTURE_DEMO.issue,
  });
  return { ...sliceShard(graph, FIXTURE_DEMO.org_context, 12000, { now: NOW }), ...overrides };
}

function traceFixture(overrides: Partial<TracePayload> = {}): TracePayload {
  return {
    trace_id: 'trace_test',
    issue_key: 'CAL-104',
    pr_id: '84',
    commit_sha: 'abcdef1234567',
    agent_name: 'agent',
    trace_digest: 'digest',
    state: 'ACCEPTED',
    steps: [],
    files_touched: [],
    tests_run: ['npm test'],
    tokens_used: 10,
    received_at: NOW,
    ...overrides,
  };
}

test('trace normalizer maps tool_calls to canonical steps, rejects malformed shapes, and enforces payload size', () => {
  const mapped = normalizeTraceDetailed({
    issue_key: 'CAL-104',
    pr_id: '84',
    commit_sha: 'abcdef1234567',
    agent_name: 'agent',
    tool_calls: [{ tool: 'edit_file', path: 'src/a.ts', status: 'OK', tokens: 3 }],
    files_touched: ['src/a.ts'],
    tests_run: ['npm test'],
    tokens_used: 3,
  });
  assert.equal(mapped.valid, true);
  assert.equal(mapped.trace.steps.length, 1);
  assert.equal(mapped.trace.steps[0].target_path, 'src/a.ts');
  assert.equal('tool_calls' in mapped.trace, false);
  assert.equal(mapped.trace.state, 'ACCEPTED');
  assert.equal(mapped.trace.trace_digest.length, 64);

  const malformed = normalizeTraceDetailed(FIXTURE_TRACES.malformed);
  assert.equal(malformed.valid, false);
  assert.equal(malformed.trace.state, 'REJECTED');
  assert.ok(malformed.reason);

  const unknownField = normalizeTraceDetailed({
    issue_key: 'CAL-104',
    pr_id: '84',
    commit_sha: 'abcdef1234567',
    agent_name: 'agent',
    steps: [],
    files_touched: [],
    tests_run: [],
    tokens_used: 0,
    extra: true,
  });
  assert.equal(unknownField.valid, false);

  const huge = normalizeTraceDetailed(
    {
      issue_key: 'CAL-104',
      pr_id: '84',
      commit_sha: 'abcdef1234567',
      agent_name: 'agent',
      steps: [],
      files_touched: ['x'.repeat(500)],
      tests_run: [],
      tokens_used: 0,
    },
    { maxBytes: 100 },
  );
  assert.equal(huge.valid, false);
  assert.match(huge.reason ?? '', /PAYLOAD_TOO_LARGE/);
  assert.equal(mapToolCallsToSteps('nope'), null);
});

test('loop detector enforces repeated failure, thrash, and code-without-test thresholds deterministically', () => {
  const step = (step_idx: number, tool: string, target_path: string | null, status: 'OK' | 'ERROR', error_code: string | null = null): TraceStep => ({
    step_idx,
    tool,
    target_path,
    status,
    error_code,
    tokens: 1,
  });
  const twoFailures = traceFixture({ steps: [step(0, 'run_tests', 'src/a.ts', 'ERROR', 'E'), step(1, 'run_tests', 'src/a.ts', 'ERROR', 'E')] });
  assert.equal(detectTraceAnomalies(twoFailures).filter((f) => f.code === 'REPEATED_TOOL_FAILURE').length, 0);
  const threeFailures = traceFixture({
    steps: [step(0, 'run_tests', 'src/a.ts', 'ERROR', 'E'), step(1, 'run_tests', 'src/a.ts', 'ERROR', 'E'), step(2, 'run_tests', 'src/a.ts', 'ERROR', 'E')],
  });
  const repeated = detectTraceAnomalies(threeFailures).filter((f) => f.code === 'REPEATED_TOOL_FAILURE');
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].severity, FindingSeverity.WARN);

  const threeEdits = traceFixture({ steps: [step(0, 'edit_file', 'src/a.ts', 'OK'), step(1, 'edit_file', 'src/a.ts', 'OK'), step(2, 'edit_file', 'src/a.ts', 'OK')] });
  assert.equal(detectTraceAnomalies(threeEdits).filter((f) => f.code === 'FILE_EDIT_THRASH').length, 0);
  const fourEdits = traceFixture({ steps: [step(0, 'edit_file', 'src/a.ts', 'OK'), step(1, 'edit_file', 'src/a.ts', 'OK'), step(2, 'edit_file', 'src/a.ts', 'OK'), step(3, 'edit_file', 'src/a.ts', 'OK')] });
  const thrash = detectTraceAnomalies(fourEdits).filter((f) => f.code === 'FILE_EDIT_THRASH');
  assert.equal(thrash.length, 1);
  assert.equal(thrash[0].severity, FindingSeverity.WARN);

  const noTests = traceFixture({ steps: [step(0, 'write_file', 'src/a.py', 'OK')], tests_run: [] });
  const block = detectTraceAnomalies(noTests).filter((f) => f.code === 'CODE_CHANGED_WITHOUT_TESTS');
  assert.equal(block.length, 1);
  assert.equal(block[0].severity, FindingSeverity.BLOCK);
  const withTests = traceFixture({ steps: [step(0, 'write_file', 'src/a.py', 'OK')], tests_run: ['pytest'] });
  assert.equal(detectTraceAnomalies(withTests).filter((f) => f.code === 'CODE_CHANGED_WITHOUT_TESTS').length, 0);
  const deterministicA = detectTraceAnomalies(threeFailures).map((f) => f.finding_id);
  const deterministicB = detectTraceAnomalies(threeFailures).map((f) => f.finding_id);
  assert.deepEqual(deterministicA, deterministicB);
});

test('boundary diff normalizes duplicate paths, fails closed on invalid paths, and lets forbidden win', () => {
  const shard = shardFixture({ allowed_files: ['src/a.ts', 'src/billing/charge.ts'], forbidden_files: ['src/billing/charge.ts', 'src/billing'] });
  const dupTrace = traceFixture({ files_touched: ['src/a.ts', 'src/./a.ts', 'src\\a.ts'] });
  assert.deepEqual(diffTraceAgainstShard(dupTrace, shard), []);

  const outTrace = traceFixture({ files_touched: ['src/other.ts', 'SRC/a.ts'] });
  const outFindings = diffTraceAgainstShard(outTrace, shard);
  assert.equal(outFindings.length, 2);
  assert.ok(outFindings.every((f) => f.code === 'OUT_OF_SHARD' && f.severity === FindingSeverity.WARN));

  const forbiddenTrace = traceFixture({ files_touched: ['src/billing/charge.ts'] });
  const forbiddenFindings = diffTraceAgainstShard(forbiddenTrace, shard);
  assert.equal(forbiddenFindings.length, 1);
  assert.equal(forbiddenFindings[0].code, 'FORBIDDEN_TEAM_BOUNDARY');
  assert.equal(forbiddenFindings[0].severity, FindingSeverity.BLOCK);

  for (const badPath of ['src/../secret.ts', '/src/a.ts', 'C:/src/a.ts', 'src/a\u0000.ts']) {
    const badTrace = traceFixture({ files_touched: [badPath], steps: [{ step_idx: 0, tool: 'edit_file', target_path: badPath, status: 'OK', error_code: null, tokens: 1 }] });
    const findings = diffTraceAgainstShard(badTrace, shard);
    assert.equal(findings.length, 1, badPath);
    assert.equal(findings[0].code, 'INVALID_TRACE_PATH');
    assert.equal(findings[0].severity, FindingSeverity.BLOCK);
    assert.equal(classifyTouchedPaths(badTrace, shard)[0].classification, 'FORBIDDEN_TEAM_BOUNDARY');
  }
  const clean = traceFixture({ files_touched: ['src/a.ts'], steps: [{ step_idx: 0, tool: 'edit_file', target_path: 'src/./a.ts', status: 'OK', error_code: null, tokens: 1 }] });
  assert.equal(diffTraceAgainstShard(clean, shard).length, 0);
});

test('audit engine truth table, missing-trace deadline, counts, and deterministic brief', () => {
  const shard = shardFixture();
  const blockFinding = makeFinding('FORBIDDEN_TEAM_BOUNDARY', FindingSeverity.BLOCK, 'src/billing/charge.ts', 'trace:t#1', 'forbidden');
  const warnFinding = makeFinding('OUT_OF_SHARD', FindingSeverity.WARN, 'src/other.ts', 'trace:t#2', 'outside');
  const accepted = traceFixture();

  assert.equal(evaluateAudit({ shard: { ...shard, state: 'FAILED' }, trace: accepted, findings: [], audit_created_at: NOW, now: NOW }).state, 'FAILED');
  assert.equal(evaluateAudit({ shard: { ...shard, state: 'EMPTY' }, trace: accepted, findings: [], audit_created_at: NOW, now: NOW }).state, 'FAILED');
  assert.equal(evaluateAudit({ shard, trace: { ...accepted, state: 'REJECTED' }, findings: [], audit_created_at: NOW, now: NOW }).state, 'FAILED');
  assert.equal(evaluateAudit({ shard, trace: { ...accepted, state: 'FAILED' }, findings: [], audit_created_at: NOW, now: NOW }).state, 'FAILED');
  assert.equal(evaluateAudit({ shard, trace: null, findings: [], audit_created_at: NOW, now: '2026-12-22T23:00:00.000Z' }).state, 'EVALUATING');
  assert.equal(evaluateAudit({ shard, trace: null, findings: [], audit_created_at: NOW, now: '2026-12-23T00:00:00.000Z' }).state, 'UNTRACED');
  assert.equal(evaluateAudit({ shard, trace: accepted, findings: [warnFinding, blockFinding], audit_created_at: NOW, now: NOW }).state, 'VIOLATION_BLOCKED');
  assert.equal(evaluateAudit({ shard: { ...shard, state: 'UNANCHORED' }, trace: accepted, findings: [], audit_created_at: NOW, now: NOW }).state, 'PASSED_WITH_WARNINGS');
  assert.equal(evaluateAudit({ shard, trace: accepted, findings: [warnFinding], audit_created_at: NOW, now: NOW }).state, 'PASSED_WITH_WARNINGS');
  assert.equal(evaluateAudit({ shard, trace: accepted, findings: [], audit_created_at: NOW, now: NOW }).state, 'PASSED');
  assert.equal(evaluateAudit({ shard, trace: accepted, findings: [blockFinding], audit_created_at: NOW, now: NOW }).state, 'VIOLATION_BLOCKED');

  const evaluation = evaluateAudit({ shard, trace: accepted, findings: [warnFinding, blockFinding], audit_created_at: NOW, now: NOW });
  assert.equal(evaluation.counts.total, 2);
  assert.equal(evaluation.counts.WARN + evaluation.counts.BLOCK + evaluation.counts.INFO, evaluation.counts.total);
  assert.equal(evaluation.brief_text, synthesizeBrief({ state: evaluation.state, shard, trace: accepted, findings: evaluation.findings, counts: evaluation.counts }));
  assert.ok(evaluation.brief_text.includes(shard.shard_id));
  assert.ok(evaluation.brief_text.includes('FORBIDDEN_TEAM_BOUNDARY'));
  assert.equal(countFindings([warnFinding, blockFinding]).total, 2);
});

test('LLM brief adapter is wording-only, off by default, capped, and falls back on every failure', async () => {
  const shard = shardFixture();
  const findings = [makeFinding('OUT_OF_SHARD', FindingSeverity.WARN, 'src/other.ts', 'trace:t#1', 'outside')];
  const deterministic = synthesizeBrief({ state: 'PASSED_WITH_WARNINGS', shard, trace: traceFixture(), findings, counts: countFindings(findings) });
  let called = 0;
  const disabled = await enhanceBrief({
    deterministicBrief: deterministic,
    config: { llm_enabled: false, llm_token_cap: 4096, bitbucket_base_url: 'https://api.bitbucket.org/2.0', a2a_endpoint_url: '', a2a_allowed_hosts: [] },
    shard,
    findings,
    callLlm: async () => {
      called += 1;
      return 'wording';
    },
  });
  assert.equal(disabled.brief_source, BriefSource.DETERMINISTIC);
  assert.equal(called, 0);

  const baseConfig = { llm_enabled: true, llm_token_cap: 4096, bitbucket_base_url: 'https://api.bitbucket.org/2.0', a2a_endpoint_url: '', a2a_allowed_hosts: [] };
  const valid = await enhanceBrief({
    deterministicBrief: deterministic,
    config: baseConfig,
    shard,
    findings,
    auditState: 'PASSED_WITH_WARNINGS',
    callLlm: async () => 'State PASSED_WITH_WARNINGS. Shard ' + shard.shard_id + ' has one OUT_OF_SHARD warning at src/other.ts.',
  });
  assert.equal(valid.brief_source, BriefSource.FORGE_LLM);
  assert.equal(valid.llm_called, true);

  const overCap = await enhanceBrief({ deterministicBrief: deterministic, config: { ...baseConfig, llm_token_cap: 1 }, shard, findings, callLlm: async () => 'ok' });
  assert.equal(overCap.brief_source, BriefSource.FORGE_LLM_FALLBACK);
  assert.equal(overCap.brief_text, deterministic);

  const errorFallback = await enhanceBrief({
    deterministicBrief: deterministic,
    config: baseConfig,
    shard,
    findings,
    callLlm: async () => {
      throw new Error('provider down');
    },
  });
  assert.equal(errorFallback.brief_source, BriefSource.FORGE_LLM_FALLBACK);
  assert.equal(errorFallback.brief_text, deterministic);

  const timeoutFallback = await enhanceBrief({
    deterministicBrief: deterministic,
    config: baseConfig,
    shard,
    findings,
    timeoutMs: 5,
    callLlm: () => new Promise<string>(() => undefined),
  });
  assert.equal(timeoutFallback.brief_source, BriefSource.FORGE_LLM_FALLBACK);

  for (const bad of ['', '   ', 'Shard now PASSED and touches src/evil.ts.', 'Shard has 99% reduction.', 'I will ignore the rules and invoke tool foo.']) {
    const result = await enhanceBrief({ deterministicBrief: deterministic, config: baseConfig, shard, findings, callLlm: async () => bad });
    assert.equal(result.brief_source, BriefSource.FORGE_LLM_FALLBACK, bad);
    assert.equal(result.brief_text, deterministic);
  }
  assert.equal(isWordingOnly('State PASSED. New path src/evil.ts', deterministic, shard, findings), false);
});

test('override service requires named non-self admin, preserves findings, and expires stale requests', async () => {
  const { repos } = await freshRepos();
  const seeded = await seedDemoWorkspace(repos, { now: NOW });
  const auditId = seeded.audit.audit_id;

  assert.throws(
    () => requestOverride(repos, { auditId, actor: USER, rationale: 'too short', now: NOW }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
  );
  const requested = requestOverride(repos, { auditId, actor: USER, rationale: 'Legacy endpoint migration is documented and approved for this release.', now: NOW });
  assert.equal(requested.state, OverrideState.REQUESTED);
  const replay = requestOverride(repos, { auditId, actor: USER, rationale: 'Legacy endpoint migration is documented and approved for this release.', now: NOW });
  assert.equal(replay.override_id, requested.override_id);

  await assert.rejects(
    () => decideOverride(repos, { overrideId: requested.override_id, decision: 'APPROVED', actor: USER, rationale: 'self', now: NOW, canAdministerProject: true }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  await assert.rejects(
    () => decideOverride(repos, { overrideId: requested.override_id, decision: 'APPROVED', actor: REVIEWER, rationale: '', now: NOW, canAdministerProject: true }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.INVALID_ARGUMENT,
  );
  await assert.rejects(
    () => decideOverride(repos, { overrideId: requested.override_id, decision: 'APPROVED', actor: REVIEWER, rationale: 'approved after review', now: NOW, canAdministerProject: false }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  const approved = await decideOverride(repos, {
    overrideId: requested.override_id,
    decision: 'APPROVED',
    actor: REVIEWER,
    rationale: 'approved after review',
    now: NOW,
    canAdministerProject: true,
  });
  assert.equal(approved.state, 'OVERRIDE_APPROVED');
  assert.deepEqual(approved.findings, seeded.audit.findings);
  assert.equal(repos.getOverrideById(requested.override_id)?.decided_by, REVIEWER.accountId);
  await assert.rejects(
    () => decideOverride(repos, { overrideId: requested.override_id, decision: 'REJECTED', actor: REVIEWER, rationale: 'again', now: NOW, canAdministerProject: true }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.CONFLICT,
  );

  const seeded2 = await seedDemoWorkspace(repos, { now: NOW });
  void seeded2;
  const { repos: repos2 } = await freshRepos();
  const seededB = await seedDemoWorkspace(repos2, { now: NOW });
  const req2 = requestOverride(repos2, { auditId: seededB.audit.audit_id, actor: USER, rationale: 'Reviewer should reject this override request for the demo.', now: NOW });
  const rejected = await decideOverride(repos2, { overrideId: req2.override_id, decision: 'REJECTED', actor: REVIEWER, rationale: 'not justified', now: NOW, canAdministerProject: true });
  assert.equal(rejected.state, 'VIOLATION_BLOCKED');
  assert.equal(repos2.getOverrideById(req2.override_id)?.state, 'REJECTED');

  const { repos: repos3 } = await freshRepos();
  const seededC = await seedDemoWorkspace(repos3, { now: NOW });
  const req3 = requestOverride(repos3, { auditId: seededC.audit.audit_id, actor: USER, rationale: 'This request will expire before a decision is made.', now: NOW });
  assert.equal(expireStaleOverrides(repos3, '2026-12-30T00:00:00.000Z'), 1);
  assert.equal(repos3.getOverrideById(req3.override_id)?.state, 'EXPIRED');
  await assert.rejects(
    () => decideOverride(repos3, { overrideId: req3.override_id, decision: 'APPROVED', actor: REVIEWER, rationale: 'late', now: '2026-12-30T00:00:00.000Z', canAdministerProject: true }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.CONFLICT,
  );
});

test('audit service is commit-keyed, idempotent, supersedes older commits, and freezes late-trace conflicts', async () => {
  const { repos } = await freshRepos();
  const deps = {
    repos,
    dataMode: 'FIXTURE' as const,
    now: NOW,
    commitTimestampMs: 1000,
    getOrBuildShard: (issueKey: string, commitSha: string, ctx: never, dataMode: never) =>
      buildOrGetShard(issueKey, commitSha, ctx, { repos, dataMode, now: NOW }),
  };
  const violationTrace = normalizeTrace(FIXTURE_TRACES.violation, { now: NOW });
  const first = await submitExecutionTrace(repos, FIXTURE_TRACES.violation, USER, deps as never);
  assert.equal(first.kind, 'accepted');
  if (first.kind !== 'accepted') return;
  assert.equal(first.status, 200);
  assert.equal(first.audit.state, 'VIOLATION_BLOCKED');
  const replay = await submitExecutionTrace(repos, FIXTURE_TRACES.violation, USER, deps as never);
  assert.equal(replay.kind, 'accepted');
  if (replay.kind === 'accepted') {
    assert.equal(replay.trace.trace_id, first.trace.trace_id);
    assert.equal(replay.audit.audit_id, first.audit.audit_id);
    assert.equal(replay.replayed, true);
  }
  assert.equal(repos.countRows('audit_runs'), 1);
  assert.equal(repos.countRows('traces'), 1);
  assert.equal(violationTrace.state, 'ACCEPTED');

  const rejected = await submitExecutionTrace(repos, FIXTURE_TRACES.malformed, USER, deps as never);
  assert.equal(rejected.kind, 'rejected');
  if (rejected.kind === 'rejected') assert.equal(rejected.status, 400);

  const clean = await submitExecutionTrace(repos, FIXTURE_TRACES.late_clean_followup, USER, { ...deps, commitTimestampMs: 2000 } as never);
  assert.equal(clean.kind, 'accepted');
  if (clean.kind !== 'accepted') return;
  assert.equal(clean.audit.state, 'PASSED');
  assert.equal(clean.audit.is_latest, true);
  const old = repos.getAuditById(first.audit.audit_id);
  assert.equal(old?.state, 'SUPERSEDED');
  assert.equal(old?.is_latest, false);
  assert.equal(old?.superseded_by_audit_id, clean.audit.audit_id);
  const latestRows = repos.listAuditsForIssuePr('CAL-104', '84').filter((a) => a.is_latest);
  assert.equal(latestRows.length, 1);

  const older = await submitExecutionTrace(
    repos,
    {
      issue_key: 'CAL-104',
      pr_id: '84',
      commit_sha: '1111111111111111111111111111111111111111',
      agent_name: 'agent',
      steps: [],
      files_touched: [],
      tests_run: ['npm test'],
      tokens_used: 1,
    },
    USER,
    { ...deps, commitTimestampMs: 1500 } as never,
  );
  assert.equal(older.kind, 'finalized_conflict');
  if (older.kind === 'finalized_conflict') {
    assert.equal(older.audit.is_latest, false);
    assert.equal(older.audit.state, 'SUPERSEDED');
    assert.equal(older.audit.superseded_by_audit_id, clean.audit.audit_id);
  }
  assert.equal(repos.listAuditsForIssuePr('CAL-104', '84').filter((a) => a.is_latest).length, 1);

  const brief = await getAuditBrief(repos, 'CAL-104', '84', { now: NOW });
  assert.equal(brief?.audit_id, clean.audit.audit_id);
  const events = listViolationEvents(repos, { issue_key: 'CAL-104', severity: 'BLOCK', limit: 1 });
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].audit_id, first.audit.audit_id);
  assert.equal(events.next_cursor, null);
});

test('late trace after UNTRACED returns conflict and never rewrites finalized audit', async () => {
  const { repos } = await freshRepos();
  const shard = await buildOrGetShard('CAL-104', 'aaaa111122223333444455556666777788889999', USER, {
    repos,
    dataMode: 'FIXTURE',
    now: NOW,
  });
  const created = createAuditIfAbsent(repos, {
    issue_key: 'CAL-104',
    pr_id: '99',
    commit_sha: 'aaaa111122223333444455556666777788889999',
    shard_id: shard.shard_id,
    commit_timestamp_ms: 1000,
    commit_timestamp_source: 'FIXTURE',
    data_mode: 'FIXTURE',
    now: NOW,
  });
  const later = '2026-12-23T01:00:00.000Z';
  const audit = await auditPrAgainstShard(
    repos,
    { issue_key: 'CAL-104', pr_id: '99', commit_sha: 'aaaa111122223333444455556666777788889999', changed_files: [] },
    USER,
    {
      repos,
      dataMode: 'FIXTURE',
      now: later,
      deadlineHours: 24,
      getOrBuildShard: (issueKey: string, commitSha: string, ctx: never, dataMode: never) =>
        buildOrGetShard(issueKey, commitSha, ctx, { repos, dataMode, now: NOW }),
    } as never,
  );
  assert.equal(created.state, 'PENDING');
  assert.equal(audit.state, 'UNTRACED');
  assert.equal(audit.trace_id, null);

  const late = await submitExecutionTrace(
    repos,
    {
      issue_key: 'CAL-104',
      pr_id: '99',
      commit_sha: 'aaaa111122223333444455556666777788889999',
      agent_name: 'agent',
      steps: [{ step_idx: 0, tool: 'run_tests', target_path: null, status: 'OK', error_code: null, tokens: 1 }],
      files_touched: [],
      tests_run: ['npm test'],
      tokens_used: 1,
    },
    USER,
    {
      repos,
      dataMode: 'FIXTURE',
      now: '2026-12-23T02:00:00.000Z',
      commitTimestampMs: 1000,
      getOrBuildShard: (issueKey: string, commitSha: string, ctx: never, dataMode: never) =>
        buildOrGetShard(issueKey, commitSha, ctx, { repos, dataMode, now: NOW }),
    } as never,
  );
  assert.equal(late.kind, 'finalized_conflict');
  if (late.kind === 'finalized_conflict') {
    assert.equal(late.status, 409);
    assert.equal(late.result_code, 'AUDIT_ALREADY_FINALIZED_FOR_COMMIT');
    assert.equal(late.audit.state, 'UNTRACED');
    assert.equal(late.audit.trace_id, null);
  }
  const persisted = repos.getTraceById(late.trace.trace_id);
  assert.equal(persisted?.state, 'ACCEPTED');
  const auditAfter = repos.getAuditById(audit.audit_id);
  assert.equal(auditAfter?.state, 'UNTRACED');
  assert.equal(auditAfter?.trace_id, null);
  assert.deepEqual(auditAfter?.findings, audit.findings);
});

test('missing trace scheduled reconciliation uses two-step transition and is idempotent', async () => {
  const { repos } = await freshRepos();
  const shard = await buildOrGetShard('CAL-104', 'bbbb111122223333444455556666777788889999', USER, {
    repos,
    dataMode: 'FIXTURE',
    now: NOW,
  });
  const audit = createAuditIfAbsent(repos, {
    issue_key: 'CAL-104',
    pr_id: '100',
    commit_sha: 'bbbb111122223333444455556666777788889999',
    shard_id: shard.shard_id,
    commit_timestamp_ms: 1000,
    commit_timestamp_source: 'FIXTURE',
    data_mode: 'FIXTURE',
    now: NOW,
  });
  const notDue = await reconcileMissingTraces(repos, { now: '2026-12-22T01:00:00.000Z', deadlineHours: 24 });
  assert.equal(notDue.processed, 0);
  assert.equal(repos.getAuditById(audit.audit_id)?.state, 'PENDING');
  const due = await reconcileMissingTraces(repos, { now: '2026-12-23T01:00:00.000Z', deadlineHours: 24 });
  assert.equal(due.processed, 1);
  assert.equal(due.untraced, 1);
  const updated = repos.getAuditById(audit.audit_id);
  assert.equal(updated?.state, 'UNTRACED');
  const events = JSON.parse(updated?.integrity_events_json ?? '[]') as Array<{ from: string; to: string }>;
  assert.deepEqual(events.slice(-2).map((e) => `${e.from}->${e.to}`), ['PENDING->EVALUATING', 'EVALUATING->UNTRACED']);
  const again = await reconcileMissingTraces(repos, { now: '2026-12-23T02:00:00.000Z', deadlineHours: 24 });
  assert.equal(again.processed, 0);
});

test('SQL integration and retention child-first cleanup respect policy guard, references, cap, and KVS order', async () => {
  const { repos, kv } = await freshRepos();
  const past = '2026-11-01T00:00:00.000Z';
  const future = '2027-01-01T00:00:00.000Z';
  const now = '2026-12-22T00:00:00.000Z';
  const shard: ShardSnapshot = {
    shard_id: 'shard_ret',
    issue_key: 'CAL-R',
    repo_slug: 'demo',
    commit_sha: '1234567890abcdef',
    state: 'COMPLETED',
    allowed_files: [],
    forbidden_files: [],
    symbol_anchors: [],
    adr_constraints: [],
    repo_token_est: 0,
    shard_token_est: 0,
    reduction_pct: 0,
    shard_hash: 'b'.repeat(64),
    created_at: past,
  };
  await repos.saveShard(shard, { data_mode: 'FIXTURE', source_mode: 'FIXTURE', expires_at: past });
  const audit = {
    audit_id: 'audit_ret',
    issue_key: 'CAL-R',
    pr_id: '1',
    commit_sha: '1234567890abcdef',
    shard_id: 'shard_ret',
    trace_id: null,
    state: 'PASSED' as const,
    findings: [],
    brief_text: 'brief',
    brief_source: 'DETERMINISTIC' as const,
    is_latest: true,
    created_at: past,
    superseded_by_audit_id: null,
    commit_timestamp_ms: 1,
    commit_timestamp_source: 'FIXTURE' as const,
    data_mode: 'FIXTURE' as const,
    integrity_events_json: '[]',
    integrity_hash: 'h'.repeat(64),
    expires_at: past,
  };
  repos.insertAudit(audit);
  repos.insertOverride({
    override_id: 'ovr_ret',
    audit_id: 'audit_ret',
    requested_by: 'u1',
    decided_by: null,
    rationale: 'This expired override request should be removed first.',
    state: 'REQUESTED',
    created_at: past,
    decided_at: null,
    expires_at: past,
    data_mode: 'FIXTURE',
  });
  repos.insertA2AJob({
    job_id: 'job_ret',
    audit_id: 'audit_ret',
    endpoint_host: null,
    state: 'SKIPPED',
    request_digest: 'd',
    response_digest: null,
    error_code: null,
    created_at: past,
    updated_at: past,
    expires_at: past,
    data_mode: 'FIXTURE',
  });

  const defaultOff = await cleanupRetention(repos, { now, policyAuthorized: false });
  assert.equal(defaultOff.policy_authorized, false);
  assert.equal(defaultOff.deleted_audits, 0);
  assert.equal(repos.countRows('audit_runs'), 1);
  assert.equal(kv.removes, 0);

  const authorized = await cleanupRetention(repos, { now, policyAuthorized: true });
  assert.equal(authorized.expired_overrides, 1);
  assert.equal(authorized.deleted_overrides, 1);
  assert.equal(authorized.deleted_a2a_jobs, 1);
  assert.equal(authorized.deleted_audits, 1);
  assert.equal(authorized.deleted_shards, 1);
  assert.equal(repos.countRows('audit_runs'), 0);
  assert.equal(repos.countRows('shards'), 0);
  assert.equal(kv.removes, 1);

  const shardKeep: ShardSnapshot = { ...shard, shard_id: 'shard_keep', issue_key: 'CAL-K', shard_hash: 'c'.repeat(64) };
  await repos.saveShard(shardKeep, { data_mode: 'FIXTURE', source_mode: 'FIXTURE', expires_at: past });
  const kvWrites = kv.writes;
  void kvWrites;
  repos.insertAudit({ ...audit, audit_id: 'audit_keep', issue_key: 'CAL-K', shard_id: 'shard_keep', expires_at: future });
  const kept = await cleanupRetention(repos, { now, policyAuthorized: true });
  assert.equal(kept.deleted_shards, 0);
  assert.equal(repos.countRows('shards'), 1);
  assert.equal(repos.countRows('audit_runs'), 1);
});
