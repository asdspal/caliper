import type { Repositories } from '../storage/repositories.ts';
import type { AuditRun, AuthContext, ShardSnapshot } from '../shared/types.ts';
import type { DataMode } from '../shared/enums.ts';
import type { LlmDeps } from '../audit/auditService.ts';
import { CaliperError, ERROR_CODES, errorEnvelope } from '../shared/errors.ts';
import type { Problem } from '../shared/types.ts';
import { nowIso } from '../shared/canonical.ts';
import { FIXTURE_COMMIT_SHA } from '../fixtures/seedDemoData.ts';
import {
  AuditBriefSchema,
  AuditRequestSchema,
  AuditRunSchema,
  FinalizedAuditConflictSchema,
  GetAuditBriefInputSchema,
  GetTaskCodeShardInputSchema,
  ListViolationEventsInput,
  ListViolationEventsResponseSchema,
  ShardSnapshotSchema,
  SubmitExecutionTraceInputSchema,
  SubmitTraceResponseSchema,
  parseToolInput,
  validateToolOutput,
} from './schemas.ts';
import { assertAsUserAccess, requireUserContext } from './authGuard.ts';
import type { AuthGuardDeps } from './authGuard.ts';
import { buildOrGetShard } from '../reposhard/shardService.ts';
import type { ShardServiceDeps } from '../reposhard/shardService.ts';
import {
  auditPrAgainstShard,
  getAuditBrief,
  listViolationEvents,
  submitExecutionTrace,
} from '../audit/auditService.ts';

export interface McpDeps {
  repos: Repositories;
  auth?: AuthGuardDeps;
  dataMode?: DataMode;
  now?: string;
  deadlineHours?: number;
  commitTimestampMs?: number;
  commitTimestampSource?: 'LIVE' | 'FIXTURE' | 'MISSING_ZERO';
  llm?: LlmDeps;
  shardService?: Partial<ShardServiceDeps>;
  resolveDefaultCommitSha?: (issueKey: string, ctx: AuthContext) => Promise<string>;
}

export type McpResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number; body: Problem & { existing_audit?: AuditRun } };

function handleError(error: unknown): McpResult {
  const envelope = errorEnvelope(error);
  return { ok: false, status: envelope.status, body: envelope.body };
}

async function resolveCommitSha(input: { issue_key: string; commit_sha?: string }, ctx: AuthContext, deps: McpDeps): Promise<string> {
  if (input.commit_sha) return input.commit_sha;
  const dataMode = deps.dataMode ?? 'FIXTURE';
  if (dataMode === 'FIXTURE') return FIXTURE_COMMIT_SHA;
  if (deps.resolveDefaultCommitSha) return deps.resolveDefaultCommitSha(input.issue_key, ctx);
  throw new CaliperError(ERROR_CODES.NOT_FOUND, 'No commit_sha was provided and no default branch HEAD is available.');
}

async function getShardFor(issueKey: string, commitSha: string, ctx: AuthContext, deps: McpDeps): Promise<ShardSnapshot> {
  const serviceDeps: ShardServiceDeps = {
    repos: deps.repos,
    dataMode: deps.dataMode ?? 'FIXTURE',
    now: deps.now,
    ...(deps.shardService ?? {}),
  };
  return buildOrGetShard(issueKey, commitSha, ctx, serviceDeps);
}

export async function get_task_code_shard(args: unknown, ctx: AuthContext, deps: McpDeps): Promise<McpResult> {
  try {
    const input = parseToolInput(GetTaskCodeShardInputSchema, args);
    await assertAsUserAccess(ctx, input.issue_key, deps.auth);
    const commitSha = await resolveCommitSha(input, ctx, deps);
    const shard = await getShardFor(input.issue_key, commitSha, ctx, deps);
    const body = validateToolOutput(ShardSnapshotSchema, shard);
    return { ok: true, status: 200, body };
  } catch (error) {
    return handleError(error);
  }
}

export async function submit_execution_trace(args: unknown, ctx: AuthContext, deps: McpDeps): Promise<McpResult> {
  try {
    const input = parseToolInput(SubmitExecutionTraceInputSchema, args);
    await assertAsUserAccess(ctx, input.issue_key, deps.auth);
    const result = await submitExecutionTrace(deps.repos, input, ctx, {
      now: deps.now ?? nowIso(),
      deadlineHours: deps.deadlineHours ?? 24,
      dataMode: deps.dataMode ?? 'FIXTURE',
      commitTimestampMs: deps.commitTimestampMs,
      commitTimestampSource: deps.commitTimestampSource,
      llm: deps.llm,
      getOrBuildShard: (issueKey, commitSha, innerCtx, dataMode) =>
        getShardFor(issueKey, commitSha, innerCtx, { ...deps, dataMode: dataMode ?? deps.dataMode }),
    });
    if (result.kind === 'rejected') {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, `Trace rejected: ${result.reason}`);
    }
    if (result.kind === 'finalized_conflict') {
      const conflict = new CaliperError(
        ERROR_CODES.AUDIT_ALREADY_FINALIZED_FOR_COMMIT,
        'The audit for this commit is finalized; the late trace is retained unattached.',
        { status: 409, extra: { existing_audit: result.audit } },
      );
      const body = FinalizedAuditConflictSchema.parse(conflict.toProblem());
      return { ok: false, status: 409, body: body as Problem & { existing_audit?: AuditRun } };
    }
    const body = validateToolOutput(SubmitTraceResponseSchema, {
      trace_id: result.trace.trace_id,
      audit_id: result.audit.audit_id,
      state: result.audit.state,
      findings: result.audit.findings,
    });
    return { ok: true, status: 200, body };
  } catch (error) {
    return handleError(error);
  }
}

export async function audit_pr_against_shard(args: unknown, ctx: AuthContext, deps: McpDeps): Promise<McpResult> {
  try {
    const input = parseToolInput(AuditRequestSchema, args);
    await assertAsUserAccess(ctx, input.issue_key, deps.auth);
    const audit = await auditPrAgainstShard(deps.repos, input, ctx, {
      now: deps.now ?? nowIso(),
      deadlineHours: deps.deadlineHours ?? 24,
      dataMode: deps.dataMode ?? 'FIXTURE',
      commitTimestampMs: deps.commitTimestampMs,
      commitTimestampSource: deps.commitTimestampSource,
      llm: deps.llm,
      getOrBuildShard: (issueKey, commitSha, innerCtx, dataMode) =>
        getShardFor(issueKey, commitSha, innerCtx, { ...deps, dataMode: dataMode ?? deps.dataMode }),
    });
    const body = validateToolOutput(AuditRunSchema, audit);
    return { ok: true, status: 200, body };
  } catch (error) {
    return handleError(error);
  }
}

export async function get_audit_brief(args: unknown, ctx: AuthContext, deps: McpDeps): Promise<McpResult> {
  try {
    const input = parseToolInput(GetAuditBriefInputSchema, args);
    await assertAsUserAccess(ctx, input.issue_key, deps.auth);
    const brief = await getAuditBrief(deps.repos, input.issue_key, input.pr_id, {
      now: deps.now ?? nowIso(),
      deadlineHours: deps.deadlineHours ?? 24,
    });
    if (!brief) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'No audit exists for this issue and PR.');
    const body = validateToolOutput(AuditBriefSchema, brief);
    return { ok: true, status: 200, body };
  } catch (error) {
    return handleError(error);
  }
}

export async function list_violation_events(args: unknown, ctx: AuthContext, deps: McpDeps): Promise<McpResult> {
  try {
    const input = parseToolInput(ListViolationEventsInput, args);
    requireUserContext(ctx, 'list violation events');
    if (input.issue_key) {
      await assertAsUserAccess(ctx, input.issue_key, deps.auth);
    }
    const result = listViolationEvents(deps.repos, input);
    let events = result.events;
    if (deps.auth?.canViewIssue) {
      const visible: AuditRun[] = [];
      for (const event of events) {
        if (await deps.auth.canViewIssue(ctx.kind === 'user' ? ctx.accountId : '', event.issue_key)) {
          visible.push(event);
        }
      }
      events = visible;
    }
    const body = validateToolOutput(ListViolationEventsResponseSchema, {
      events,
      next_cursor: result.next_cursor,
    });
    return { ok: true, status: 200, body };
  } catch (error) {
    return handleError(error);
  }
}

export const mcpHandlers = {
  get_task_code_shard,
  submit_execution_trace,
  audit_pr_against_shard,
  get_audit_brief,
  list_violation_events,
} as const;

export async function dispatchMcpAction(
  action: keyof typeof mcpHandlers,
  args: unknown,
  ctx: AuthContext,
  deps: McpDeps,
): Promise<McpResult> {
  const handler = mcpHandlers[action];
  if (!handler) {
    return handleError(new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'Unknown MCP action.'));
  }
  return handler(args, ctx, deps);
}
