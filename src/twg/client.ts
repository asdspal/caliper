import type { AuthContext } from '../shared/types.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';

export const CURATED_TEAMWORK_QUERY = `
query CaliperIssueContext($issueKey: String!) {
  teamworkGraph {
    jiraIssue(issueKey: $issueKey) {
      ari
      linkedAdrPages { ari title constraints }
      owningTeam { ari id forbiddenPaths }
      linkedGoals { ari }
    }
  }
}`;

export interface TeamworkGraphData {
  issue_ari: string;
  adr_aris: string[];
  adr_constraints: string[];
  owning_team_id: string | null;
  forbidden_team_paths: string[];
  goal_aris: string[];
}

export type TwgResult =
  | { ok: true; data: TeamworkGraphData; status: number; elapsed_ms: number }
  | { ok: false; code: string; status: number; message: string; elapsed_ms: number };

export interface TwgFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get?(name: string): string | null };
  text?(): Promise<string>;
  json?(): Promise<unknown>;
}

export type TwgFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<TwgFetchResponse>;

export interface TwgRequestOptions {
  issueKey: string;
  authCtx: AuthContext;
  query?: string;
  endpoint?: string;
  fetchImpl?: TwgFetch;
  timeoutMs?: number;
}

export async function requestTeamworkGraph(options: TwgRequestOptions): Promise<TwgResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 2500;
  if (options.authCtx.kind !== 'user' || !options.authCtx.accountId) {
    return {
      ok: false,
      code: ERROR_CODES.AUTH_FORBIDDEN,
      status: 403,
      message: 'A signed-in user context is required for Teamwork Graph.',
      elapsed_ms: Date.now() - started,
    };
  }
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as TwgFetch | undefined);
  if (!fetchImpl) {
    return {
      ok: false,
      code: 'TWG_UNAVAILABLE',
      status: 503,
      message: 'No fetch implementation is available for Teamwork Graph.',
      elapsed_ms: Date.now() - started,
    };
  }
  const endpoint = options.endpoint ?? 'https://api.atlassian.com/graphql';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: options.query ?? CURATED_TEAMWORK_QUERY,
        variables: { issueKey: options.issueKey },
      }),
      signal: controller.signal,
    });
    const elapsed = Date.now() - started;
    if (!response.ok) {
      return {
        ok: false,
        code: response.status === 403 ? ERROR_CODES.AUTH_FORBIDDEN : 'TWG_API_ERROR',
        status: response.status,
        message: `Teamwork Graph returned HTTP ${response.status}.`,
        elapsed_ms: elapsed,
      };
    }
    let raw: unknown;
    try {
      raw = response.json ? await response.json() : JSON.parse((await response.text?.()) ?? '');
    } catch {
      return {
        ok: false,
        code: 'TWG_MALFORMED_RESPONSE',
        status: 502,
        message: 'Teamwork Graph returned malformed JSON.',
        elapsed_ms: elapsed,
      };
    }
    const parsed = parseTwgResponse(raw, options.issueKey);
    if (!parsed) {
      return {
        ok: false,
        code: 'TWG_MALFORMED_RESPONSE',
        status: 502,
        message: 'Teamwork Graph response shape was invalid.',
        elapsed_ms: elapsed,
      };
    }
    return { ok: true, data: parsed, status: response.status, elapsed_ms: elapsed };
  } catch (error) {
    const elapsed = Date.now() - started;
    const isAbort = error instanceof Error && (error.name === 'AbortError' || /abort|timeout/i.test(error.message));
    return {
      ok: false,
      code: isAbort ? ERROR_CODES.DEPENDENCY_TIMEOUT : 'TWG_API_ERROR',
      status: isAbort ? 504 : 502,
      message: isAbort ? 'Teamwork Graph request timed out.' : 'Teamwork Graph request failed.',
      elapsed_ms: elapsed,
    };
  } finally {
    clearTimeout(timer);
  }
}

export const queryTeamworkGraph = requestTeamworkGraph;

function parseTwgResponse(raw: unknown, issueKey: string): TeamworkGraphData | null {
  if (!raw || typeof raw !== 'object') return null;
  const root = raw as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : root) as Record<
    string,
    unknown
  >;
  const graph = (data.teamworkGraph && typeof data.teamworkGraph === 'object'
    ? (data.teamworkGraph as Record<string, unknown>)
    : data) as Record<string, unknown>;
  const issue = (graph.jiraIssue ?? graph.issue ?? graph) as Record<string, unknown>;
  if (!issue || typeof issue !== 'object') return null;
  const issueAri = typeof issue.ari === 'string' ? issue.ari : typeof issue.issue_ari === 'string' ? issue.issue_ari : null;
  if (!issueAri) return null;
  const adrNodes = Array.isArray(issue.linkedAdrPages)
    ? (issue.linkedAdrPages as unknown[])
    : Array.isArray(issue.adr_pages)
      ? (issue.adr_pages as unknown[])
      : [];
  const adrAris: string[] = [];
  const adrConstraints: string[] = [];
  for (const node of adrNodes) {
    if (!node || typeof node !== 'object') return null;
    const n = node as Record<string, unknown>;
    if (typeof n.ari === 'string') adrAris.push(n.ari);
    if (Array.isArray(n.constraints)) {
      for (const c of n.constraints) if (typeof c === 'string') adrConstraints.push(c);
    }
  }
  const team = issue.owningTeam && typeof issue.owningTeam === 'object' ? (issue.owningTeam as Record<string, unknown>) : null;
  const owningTeamId =
    team && typeof team.id === 'string' ? team.id : team && typeof team.ari === 'string' ? team.ari : null;
  const forbidden = team && Array.isArray(team.forbiddenPaths)
    ? team.forbiddenPaths.filter((p): p is string => typeof p === 'string')
    : [];
  const goalNodes = Array.isArray(issue.linkedGoals) ? (issue.linkedGoals as unknown[]) : [];
  const goalAris = goalNodes
    .map((g) => (g && typeof g === 'object' && typeof (g as Record<string, unknown>).ari === 'string' ? (g as Record<string, unknown>).ari : null))
    .filter((v): v is string => v !== null);
  void issueKey;
  return {
    issue_ari: issueAri,
    adr_aris: [...new Set(adrAris)],
    adr_constraints: [...new Set(adrConstraints)],
    owning_team_id: owningTeamId,
    forbidden_team_paths: [...new Set(forbidden)],
    goal_aris: [...new Set(goalAris)],
  };
}

export function twgErrorEnvelope(result: Extract<TwgResult, { ok: false }>): CaliperError {
  return new CaliperError(result.code, result.message, { status: result.status });
}
