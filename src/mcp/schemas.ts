import { z } from 'zod';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';

const nonEmpty = (max: number) => z.string().min(1).max(max);
const nullableString = (max: number) => z.union([z.string().max(max), z.null()]);

export const ProblemSchema = z
  .object({
    type: z.string().min(1),
    title: z.string().min(1),
    status: z.number().int().min(400).max(599),
    code: z.string().min(1),
    detail: z.string(),
    correlation_id: z.string().min(1),
  })
  .strict();

export const FindingSeveritySchema = z.enum(['INFO', 'WARN', 'BLOCK']);

export const TraceStepInputSchema = z
  .object({
    step_idx: z.number().int().nonnegative(),
    tool: nonEmpty(128),
    target_path: nullableString(2048),
    status: z.enum(['OK', 'ERROR']),
    error_code: nullableString(128),
    tokens: z.number().int().nonnegative(),
  })
  .strict();

export const TraceInputSchema = z
  .object({
    issue_key: nonEmpty(64),
    pr_id: nonEmpty(64),
    commit_sha: z.string().min(7).max(64),
    agent_name: nonEmpty(128),
    steps: z.array(TraceStepInputSchema),
    files_touched: z.array(z.string().max(2048)),
    tests_run: z.array(z.string().max(512)),
    tokens_used: z.number().int().nonnegative(),
  })
  .strict();

export const ShardSnapshotSchema = z
  .object({
    shard_id: z.string().min(1),
    issue_key: z.string().min(1),
    repo_slug: z.string().min(1),
    commit_sha: z.string().min(1),
    state: z.enum(['QUEUED', 'BUILDING', 'COMPLETED', 'UNANCHORED', 'EMPTY', 'FAILED']),
    allowed_files: z.array(z.string()),
    forbidden_files: z.array(z.string()),
    symbol_anchors: z.array(z.string()),
    adr_constraints: z.array(z.string()),
    repo_token_est: z.number().int().nonnegative(),
    shard_token_est: z.number().int().nonnegative(),
    reduction_pct: z.number().min(0).max(100),
    shard_hash: z.string().regex(/^[a-f0-9]{64}$/),
    created_at: z.string().min(1),
  })
  .strict();

export const AuditFindingSchema = z
  .object({
    finding_id: z.string().min(1),
    code: z.string().min(1),
    severity: FindingSeveritySchema,
    target_path: z.union([z.string(), z.null()]),
    evidence_ref: z.string().min(1),
    message: z.string(),
  })
  .strict();

export const AuditRunStateSchema = z.enum([
  'PENDING',
  'EVALUATING',
  'PASSED',
  'PASSED_WITH_WARNINGS',
  'UNTRACED',
  'VIOLATION_BLOCKED',
  'OVERRIDE_APPROVED',
  'FAILED',
  'ABORTED',
  'SUPERSEDED',
]);

export const BriefSourceSchema = z.enum(['DETERMINISTIC', 'FORGE_LLM', 'FORGE_LLM_FALLBACK']);

export const AuditRunSchema = z
  .object({
    audit_id: z.string().min(1),
    issue_key: z.string().min(1),
    pr_id: z.string().min(1),
    commit_sha: z.string().min(1),
    shard_id: z.string().min(1),
    trace_id: z.union([z.string(), z.null()]),
    state: AuditRunStateSchema,
    findings: z.array(AuditFindingSchema),
    brief_text: z.string(),
    brief_source: BriefSourceSchema,
    is_latest: z.boolean(),
    created_at: z.string().min(1),
    superseded_by_audit_id: z.union([z.string(), z.null()]),
  })
  .strict();

export const SubmitTraceResponseSchema = z
  .object({
    trace_id: z.string().min(1),
    audit_id: z.string().min(1),
    state: AuditRunStateSchema,
    findings: z.array(AuditFindingSchema),
  })
  .strict();

export const AuditBriefSchema = z
  .object({
    audit_id: z.string().min(1),
    state: AuditRunStateSchema,
    brief_source: BriefSourceSchema,
    brief_text: z.string(),
    findings: z.array(AuditFindingSchema),
  })
  .strict();

export const FinalizedAuditConflictSchema = ProblemSchema.extend({
  code: z.literal('AUDIT_ALREADY_FINALIZED_FOR_COMMIT'),
  existing_audit: AuditRunSchema,
}).strict();

export const GetTaskCodeShardInputSchema = z
  .object({
    issue_key: nonEmpty(64),
    commit_sha: z.string().min(7).max(64).optional(),
  })
  .strict();

export const SubmitExecutionTraceInputSchema = TraceInputSchema;

export const AuditRequestSchema = z
  .object({
    issue_key: nonEmpty(64),
    pr_id: nonEmpty(64),
    commit_sha: z.string().min(7).max(64),
    changed_files: z.array(z.string().max(2048)),
  })
  .strict();

export const GetAuditBriefInputSchema = z
  .object({
    issue_key: nonEmpty(64),
    pr_id: nonEmpty(64),
  })
  .strict();

export const ListViolationEventsInput = z
  .object({
    issue_key: nonEmpty(64).optional(),
    severity: z.enum(['WARN', 'BLOCK']).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const ListViolationEventsResponseSchema = z
  .object({
    events: z.array(AuditRunSchema),
    next_cursor: z.union([z.string(), z.null()]),
  })
  .strict();

export const TOOL_SCHEMAS = {
  get_task_code_shard: { input: GetTaskCodeShardInputSchema, output: ShardSnapshotSchema },
  submit_execution_trace: { input: SubmitExecutionTraceInputSchema, output: SubmitTraceResponseSchema },
  audit_pr_against_shard: { input: AuditRequestSchema, output: AuditRunSchema },
  get_audit_brief: { input: GetAuditBriefInputSchema, output: AuditBriefSchema },
  list_violation_events: { input: ListViolationEventsInput, output: ListViolationEventsResponseSchema },
} as const;

export function parseToolInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join('.') : 'input';
    const message = issue ? issue.message : 'Malformed input';
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, `Invalid ${path}: ${message}`);
  }
  return parsed.data;
}

export function validateToolOutput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join('.') : 'output';
    throw new CaliperError(ERROR_CODES.INTERNAL_ERROR, `Output validation failed at ${path}.`);
  }
  return parsed.data;
}
