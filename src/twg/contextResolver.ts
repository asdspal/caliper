import type { AuthContext, OrgContextBundle } from '../shared/types.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { FIXTURE_DEMO, FIXTURE_ISSUE_KEY } from '../fixtures/seedDemoData.ts';
import { requestTeamworkGraph } from './client.ts';
import type { TwgFetch } from './client.ts';

export interface ResolveContextDeps {
  mode?: 'LIVE' | 'FIXTURE' | 'TWG_FALLBACK';
  fixtureContext?: OrgContextBundle;
  fetchImpl?: TwgFetch;
  timeoutMs?: number;
  endpoint?: string;
  fallback?: (issueKey: string) => Promise<OrgContextBundle> | OrgContextBundle;
}

function emptyBundle(issueKey: string, sourceMode: OrgContextBundle['source_mode']): OrgContextBundle {
  return {
    issue_key: issueKey,
    issue_ari: `ari:cloud:jira:unknown:issue/${issueKey}`,
    adr_aris: [],
    adr_constraints: [],
    owning_team_id: null,
    forbidden_team_paths: [],
    goal_aris: [],
    anchored: false,
    source_mode: sourceMode,
  };
}

export async function resolveOrgContext(
  issueKey: string,
  authCtx: AuthContext,
  deps: ResolveContextDeps = {},
): Promise<OrgContextBundle> {
  if (authCtx.kind !== 'user' || !authCtx.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'A signed-in user context is required to resolve issue context.');
  }
  const mode = deps.mode ?? 'LIVE';
  if (mode === 'FIXTURE') {
    const base =
      deps.fixtureContext ??
      (issueKey === FIXTURE_ISSUE_KEY
        ? FIXTURE_DEMO.org_context
        : emptyBundle(issueKey, 'FIXTURE'));
    return { ...base, issue_key: issueKey, adr_aris: [...base.adr_aris], adr_constraints: [...base.adr_constraints], forbidden_team_paths: [...base.forbidden_team_paths], goal_aris: [...base.goal_aris] };
  }
  if (mode === 'TWG_FALLBACK') {
    if (deps.fallback) return await deps.fallback(issueKey);
    return emptyBundle(issueKey, 'TWG_FALLBACK');
  }
  const result = await requestTeamworkGraph({
    issueKey,
    authCtx,
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.timeoutMs,
    endpoint: deps.endpoint,
  });
  if (result.ok) {
    const data = result.data;
    return {
      issue_key: issueKey,
      issue_ari: data.issue_ari,
      adr_aris: data.adr_aris,
      adr_constraints: data.adr_constraints,
      owning_team_id: data.owning_team_id,
      forbidden_team_paths: data.forbidden_team_paths,
      goal_aris: data.goal_aris,
      anchored: data.adr_aris.length > 0,
      source_mode: 'LIVE',
    };
  }
  if (deps.fallback) {
    const fallback = await deps.fallback(issueKey);
    return { ...fallback, source_mode: 'TWG_FALLBACK', anchored: fallback.adr_aris.length > 0 };
  }
  return emptyBundle(issueKey, 'TWG_FALLBACK');
}
