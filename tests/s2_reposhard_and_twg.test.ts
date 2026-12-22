import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyMigrations, openSqliteTestDb } from '../src/storage/sqlSchema.ts';
import { MemoryKvStore, Repositories } from '../src/storage/repositories.ts';
import { buildDependencyGraph } from '../src/reposhard/graphBuilder.ts';
import { sliceShard } from '../src/reposhard/slicer.ts';
import { computeCompressionMetrics, estimateTokens } from '../src/reposhard/compressionMetrics.ts';
import { buildOrGetShard } from '../src/reposhard/shardService.ts';
import { requestTeamworkGraph } from '../src/twg/client.ts';
import { resolveOrgContext } from '../src/twg/contextResolver.ts';
import { BitbucketClient } from '../src/bitbucket/client.ts';
import { handleBitbucketPrWebhook, extractIssueKeyFromEvent } from '../src/bitbucket/webhookHandler.ts';
import { CaliperError, ERROR_CODES } from '../src/shared/errors.ts';
import { FIXTURE_DEMO, FIXTURE_COMMIT_SHA, FIXTURE_ISSUE_KEY, FIXTURE_REPO_SLUG } from '../src/fixtures/seedDemoData.ts';
import type { OrgContextBundle } from '../src/shared/types.ts';

const USER = { kind: 'user' as const, accountId: 'user-1' };

function freshGraph() {
  return buildDependencyGraph(FIXTURE_DEMO.files, {
    repo_slug: FIXTURE_REPO_SLUG,
    issue_key: FIXTURE_ISSUE_KEY,
    commit_sha: FIXTURE_COMMIT_SHA,
    issue_metadata: FIXTURE_DEMO.issue,
  });
}

async function freshRepos() {
  const db = await openSqliteTestDb();
  applyMigrations(db);
  const kv = new MemoryKvStore();
  return { repos: new Repositories(db, kv), kv };
}

test('dependency graph fixture determinism parses TS, JS, and Python imports and symbols without executing code', () => {
  const graph = freshGraph();
  assert.deepEqual(graph.edges.get('src/auth/middleware.ts'), ['src/shared/session.ts', 'src/shared/types.ts']);
  assert.deepEqual(graph.edges.get('src/shared/session.ts'), ['src/shared/crypto.ts', 'src/shared/types.ts']);
  assert.deepEqual(graph.edges.get('src/ui/app.js'), ['src/ui/view.js']);
  assert.deepEqual(graph.edges.get('src/jobs/cleanup.py'), ['src/jobs/helpers.py']);
  assert.deepEqual(graph.symbols.get('authenticateRequest'), ['src/auth/middleware.ts']);
  assert.deepEqual(graph.symbols.get('verifyToken'), ['src/auth/middleware.ts']);
  assert.deepEqual(graph.symbols.get('run_cleanup'), ['src/jobs/cleanup.py']);
  assert.ok(!graph.fileMap.has('docs/notes.md'));
  const again = freshGraph();
  assert.deepEqual([...again.edges.entries()], [...graph.edges.entries()]);
  assert.equal(sliceShard(graph, FIXTURE_DEMO.org_context, 12000).shard_hash, sliceShard(again, FIXTURE_DEMO.org_context, 12000).shard_hash);
});

test('slicer is deterministic, respects budget skipping, computes measured metrics, and emits EMPTY or UNANCHORED', () => {
  const graph = freshGraph();
  const snapshot = sliceShard(graph, FIXTURE_DEMO.org_context, 12000);
  assert.equal(snapshot.state, 'COMPLETED');
  assert.deepEqual(snapshot.allowed_files, [
    'src/auth/middleware.ts',
    'src/shared/crypto.ts',
    'src/shared/session.ts',
    'src/shared/types.ts',
  ]);
  assert.deepEqual(snapshot.forbidden_files, ['src/billing/charge.ts']);
  assert.equal(snapshot.shard_hash.length, 64);
  assert.ok(snapshot.repo_token_est > snapshot.shard_token_est);
  assert.ok(snapshot.reduction_pct > 0 && snapshot.reduction_pct <= 100);
  assert.equal(snapshot.reduction_pct, Math.round(snapshot.reduction_pct * 10) / 10);
  const repeat = sliceShard(graph, FIXTURE_DEMO.org_context, 12000);
  assert.equal(repeat.shard_hash, snapshot.shard_hash);
  assert.deepEqual(repeat.allowed_files, snapshot.allowed_files);

  const middlewareTokens = estimateTokens(graph.fileMap.get('src/auth/middleware.ts')?.content ?? '');
  const typesTokens = estimateTokens(graph.fileMap.get('src/shared/types.ts')?.content ?? '');
  const sessionTokens = estimateTokens(graph.fileMap.get('src/shared/session.ts')?.content ?? '');
  assert.ok(sessionTokens > 0);
  const tight = sliceShard(graph, FIXTURE_DEMO.org_context, middlewareTokens + typesTokens);
  assert.ok(tight.allowed_files.includes('src/auth/middleware.ts'));
  assert.ok(!tight.allowed_files.includes('src/shared/session.ts'));
  assert.ok(tight.allowed_files.includes('src/shared/types.ts'));

  const emptyBudget = sliceShard(graph, FIXTURE_DEMO.org_context, 0);
  assert.equal(emptyBudget.state, 'EMPTY');
  assert.deepEqual(emptyBudget.allowed_files, []);

  const noSeeds = buildDependencyGraph(FIXTURE_DEMO.files, {
    repo_slug: FIXTURE_REPO_SLUG,
    issue_key: FIXTURE_ISSUE_KEY,
    commit_sha: FIXTURE_COMMIT_SHA,
  });
  const empty = sliceShard(noSeeds, FIXTURE_DEMO.org_context, 12000);
  assert.equal(empty.state, 'EMPTY');
  assert.equal(empty.shard_token_est, 0);

  const unanchoredCtx: OrgContextBundle = { ...FIXTURE_DEMO.org_context, anchored: false, adr_aris: [], adr_constraints: [] };
  const unanchored = sliceShard(graph, unanchoredCtx, 12000);
  assert.equal(unanchored.state, 'UNANCHORED');
  assert.ok(unanchored.allowed_files.length > 0);

  const zero = computeCompressionMetrics([], []);
  assert.equal(zero.repo_token_est, 0);
  assert.equal(zero.shard_token_est, 0);
  assert.equal(zero.reduction_pct, 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
});

test('Teamwork Graph client returns typed success, timeout, malformed, fallback, and missing-ADR context', async () => {
  const okFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: {
        teamworkGraph: {
          jiraIssue: {
            ari: 'ari:cloud:jira:site:issue/CAL-104',
            linkedAdrPages: [{ ari: 'ari:cloud:confluence:site:page/1', constraints: ['keep auth pure'] }],
            owningTeam: { ari: 'ari:cloud:identity:site:team/auth', forbiddenPaths: ['src/billing'] },
            linkedGoals: [{ ari: 'ari:cloud:jira:site:goal/1' }],
          },
        },
      },
    }),
  });
  const ok = await requestTeamworkGraph({ issueKey: 'CAL-104', authCtx: USER, fetchImpl: okFetch as never });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.data.issue_ari, 'ari:cloud:jira:site:issue/CAL-104');
    assert.deepEqual(ok.data.adr_constraints, ['keep auth pure']);
    assert.deepEqual(ok.data.forbidden_team_paths, ['src/billing']);
  }
  const ctx = await resolveOrgContext('CAL-104', USER, { mode: 'LIVE', fetchImpl: okFetch as never });
  assert.equal(ctx.anchored, true);
  assert.equal(ctx.source_mode, 'LIVE');

  const noAdrFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { teamworkGraph: { jiraIssue: { ari: 'ari:cloud:jira:site:issue/CAL-2', linkedAdrPages: [] } } } }),
  });
  const noAdr = await resolveOrgContext('CAL-2', USER, { mode: 'LIVE', fetchImpl: noAdrFetch as never });
  assert.equal(noAdr.anchored, false);
  assert.equal(noAdr.source_mode, 'LIVE');

  const timeout = await requestTeamworkGraph({
    issueKey: 'CAL-104',
    authCtx: USER,
    timeoutMs: 5,
    fetchImpl: (async () => {
      throw new Error('timeout');
    }) as never,
  });
  assert.equal(timeout.ok, false);
  if (!timeout.ok) assert.equal(timeout.code, ERROR_CODES.DEPENDENCY_TIMEOUT);

  const malformed = await requestTeamworkGraph({
    issueKey: 'CAL-104',
    authCtx: USER,
    fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) })) as never,
  });
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.equal(malformed.code, 'TWG_MALFORMED_RESPONSE');

  const fallback = await resolveOrgContext('CAL-104', USER, {
    mode: 'LIVE',
    fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as never,
  });
  assert.equal(fallback.source_mode, 'TWG_FALLBACK');
  assert.equal(fallback.anchored, false);

  const fixture = await resolveOrgContext('CAL-104', USER, { mode: 'FIXTURE' });
  assert.equal(fixture.source_mode, 'FIXTURE');
  assert.equal(fixture.anchored, true);

  await assert.rejects(
    () => resolveOrgContext('CAL-104', { kind: 'app' }, { mode: 'FIXTURE' }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
});

test('Bitbucket client maps tree, blob, PR, and diff with bounded retry and size caps', async () => {
  let calls = 0;
  const fetchImpl = async (url: string) => {
    calls += 1;
    if (url.includes('/src/') && url.includes('pagelen')) {
      if (calls === 1) return { ok: false, status: 500, text: async () => 'err' };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ values: [{ path: 'src/a.ts', type: 'commit_file', size: 10 }, { path: 'src', type: 'commit_directory' }] }),
      };
    }
    if (url.endsWith('/diff')) return { ok: true, status: 200, text: async () => 'diff --git a/x b/x' };
    if (url.includes('/pullrequests/')) return { ok: true, status: 200, text: async () => JSON.stringify({ id: 84, title: 'CAL-104' }) };
    return { ok: true, status: 200, text: async () => 'export const a = 1;' };
  };
  const client = new BitbucketClient({ fetchImpl: fetchImpl as never, token: 'test-token' });
  const tree = await client.fetchTree('ws', 'repo', 'main');
  assert.equal(tree.ok, true);
  if (tree.ok) {
    assert.equal(tree.data.length, 2);
    assert.equal(tree.data[0].path, 'src/a.ts');
  }
  assert.ok(calls >= 2);
  const blob = await client.fetchBlob('ws', 'repo', 'src/a.ts', 'abcdef1234567');
  assert.equal(blob.ok, true);
  if (blob.ok) assert.equal(blob.data.content, 'export const a = 1;');
  const pr = await client.fetchPullRequest('ws', 'repo', '84');
  assert.equal(pr.ok, true);
  const diff = await client.fetchPullRequestDiff('ws', 'repo', '84');
  assert.equal(diff.ok, true);
  if (diff.ok) assert.ok(diff.data.includes('diff --git'));

  const tiny = new BitbucketClient({ fetchImpl: fetchImpl as never, maxResponseBytes: 5 });
  const tooBig = await tiny.fetchTree('ws', 'repo', 'main');
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.code, ERROR_CODES.SIZE_LIMIT_EXCEEDED);

  const timeoutClient = new BitbucketClient({
    fetchImpl: (async () => {
      throw new Error('timeout');
    }) as never,
  });
  const timedOut = await timeoutClient.fetchPullRequest('ws', 'repo', '84');
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.code, ERROR_CODES.DEPENDENCY_TIMEOUT);
});

test('Bitbucket PR webhook extracts one key, hard-stops unbound events, and deduplicates delivery', async () => {
  assert.equal(extractIssueKeyFromEvent({ title: 'CAL-104: fix auth', sourceBranch: 'feature/CAL-104-fix' }), 'CAL-104');
  assert.throws(
    () => extractIssueKeyFromEvent({ title: 'no key here' }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.ISSUE_LINK_NOT_FOUND,
  );
  assert.throws(
    () => extractIssueKeyFromEvent({ title: 'CAL-104 and CAL-105' }),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.ISSUE_LINK_AMBIGUOUS,
  );

  const { repos } = await freshRepos();
  const deps = {
    repos,
    configuredWorkspace: 'demo-ws',
    configuredRepo: FIXTURE_REPO_SLUG,
    now: '2026-12-22T00:00:00.000Z',
    dataMode: 'FIXTURE' as const,
    getOrBuildShard: (issueKey: string, commitSha: string, ctx: never, dataMode: never) =>
      buildOrGetShard(issueKey, commitSha, ctx, { repos, dataMode, now: '2026-12-22T00:00:00.000Z' }),
  };
  const event = {
    authCtx: { kind: 'webhook' as const, installationId: 'inst-1', eventId: 'evt-1' },
    workspaceSlug: 'demo-ws',
    repoSlug: FIXTURE_REPO_SLUG,
    prId: '84',
    commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    commitTimestampMs: 1000,
    title: 'CAL-104: fix auth',
    changedFiles: ['src/auth/middleware.ts'],
    dataMode: 'FIXTURE' as const,
  };
  const first = await handleBitbucketPrWebhook(event, deps as never);
  assert.equal(first.duplicate, false);
  assert.equal(first.audit.state, 'EVALUATING');
  const second = await handleBitbucketPrWebhook(event, deps as never);
  assert.equal(second.duplicate, true);
  assert.equal(repos.countRows('audit_runs'), 1);

  await assert.rejects(
    () => handleBitbucketPrWebhook({ ...event, workspaceSlug: 'other-ws' }, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
  await assert.rejects(
    () => handleBitbucketPrWebhook({ ...event, authCtx: USER }, deps as never),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
});

test('shard service persists terminal snapshots once, reads without cache writes, and reports UNANCHORED, EMPTY, FAILED', async () => {
  const { repos, kv } = await freshRepos();
  const deps = { repos, dataMode: 'FIXTURE' as const, now: '2026-12-22T00:00:00.000Z' };
  const first = await buildOrGetShard(FIXTURE_ISSUE_KEY, FIXTURE_COMMIT_SHA, USER, deps);
  assert.equal(first.state, 'COMPLETED');
  assert.equal(kv.writes, 1);
  const again = await buildOrGetShard(FIXTURE_ISSUE_KEY, FIXTURE_COMMIT_SHA, USER, deps);
  assert.equal(again.shard_hash, first.shard_hash);
  assert.equal(kv.writes, 1);
  const cached = await repos.getShardById(first.shard_id);
  assert.equal(cached?.shard_hash, first.shard_hash);
  assert.equal(kv.writes, 1);

  const unanchored = await buildOrGetShard('CAL-U', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', USER, {
    repos,
    dataMode: 'FIXTURE',
    now: '2026-12-22T00:00:00.000Z',
    fixture: { orgContext: { ...FIXTURE_DEMO.org_context, issue_key: 'CAL-U', anchored: false } },
  });
  assert.equal(unanchored.state, 'UNANCHORED');

  const empty = await buildOrGetShard('CAL-E', 'cccccccccccccccccccccccccccccccccccccccc', USER, {
    repos,
    dataMode: 'FIXTURE',
    now: '2026-12-22T00:00:00.000Z',
    fixture: { files: [] },
  });
  assert.equal(empty.state, 'EMPTY');

  const hugeFiles = Array.from({ length: 10001 }, (_, i) => ({ path: `src/f${i}.ts`, content: 'x' }));
  const failed = await buildOrGetShard('CAL-F', 'dddddddddddddddddddddddddddddddddddddddd', USER, {
    repos,
    dataMode: 'FIXTURE',
    now: '2026-12-22T00:00:00.000Z',
    fixture: { files: hugeFiles },
  });
  assert.equal(failed.state, 'FAILED');
  const writesBefore = kv.writes;
  await repos.getShardById(failed.shard_id);
  assert.equal(kv.writes, writesBefore);

  await assert.rejects(
    () => buildOrGetShard('CAL-F', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', { kind: 'app' }, deps),
    (error: unknown) => error instanceof CaliperError && error.code === ERROR_CODES.AUTH_FORBIDDEN,
  );
});

test(
  'SPK-04 live Teamwork Graph',
  { skip: !process.env.CALIPER_TWG_TEST_ISSUE_KEY || !process.env.CALIPER_DEV_SITE_URL },
  async () => {
    const issueKey = process.env.CALIPER_TWG_TEST_ISSUE_KEY as string;
    const result = await resolveOrgContext(issueKey, USER, { mode: 'LIVE', endpoint: process.env.CALIPER_DEV_SITE_URL });
    assert.equal(result.issue_key, issueKey);
  },
);

test(
  'SPK-06 live Bitbucket',
  { skip: !process.env.CALIPER_BITBUCKET_WORKSPACE || !process.env.CALIPER_BITBUCKET_REPO || !process.env.CALIPER_BITBUCKET_PR_ID },
  async () => {
    const workspace = process.env.CALIPER_BITBUCKET_WORKSPACE as string;
    const repo = process.env.CALIPER_BITBUCKET_REPO as string;
    const prId = process.env.CALIPER_BITBUCKET_PR_ID as string;
    const client = new BitbucketClient({ token: process.env.BITBUCKET_API_TOKEN });
    const pr = await client.fetchPullRequest(workspace, repo, prId);
    assert.ok(pr.ok);
  },
);

test(
  'SPK-09 live compression measurement',
  { skip: !process.env.CALIPER_LIVE_REPO },
  async () => {
    const snapshot = await buildOrGetShard('CAL-104', FIXTURE_COMMIT_SHA, USER, {
      repos: (await freshRepos()).repos,
      dataMode: 'FIXTURE',
      repoSlug: process.env.CALIPER_LIVE_REPO,
    });
    assert.ok(snapshot.repo_token_est >= snapshot.shard_token_est);
  },
);
