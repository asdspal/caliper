import { z } from 'zod';
import type { Repositories } from '../storage/repositories.ts';
import type { AuditFinding, AuditRun, AuthContext, Problem } from '../shared/types.ts';
import { CaliperError, ERROR_CODES, toProblem } from '../shared/errors.ts';
import { nowIso } from '../shared/canonical.ts';
import { FIXTURE_COMMIT_SHA, FIXTURE_DEMO, FIXTURE_ISSUE_KEY } from '../fixtures/seedDemoData.ts';
import { assertAsUserAccess } from '../mcp/authGuard.ts';
import type { AuthGuardDeps } from '../mcp/authGuard.ts';
import { buildOrGetShard } from '../reposhard/shardService.ts';
import type { ShardServiceDeps } from '../reposhard/shardService.ts';
import { requestOverride } from '../audit/overrideService.ts';

export interface RovoDeps {
  repos: Repositories;
  auth?: AuthGuardDeps;
  dataMode?: 'LIVE' | 'FIXTURE';
  now?: string;
  shardService?: Partial<ShardServiceDeps>;
  resolveAris?: (issueKey: string) => string[] | Promise<string[]>;
}

export type RovoResult<T> = ({ ok: true } & T) | { ok: false; error: Problem };

const FetchShardSummaryInput = z.object({ issue_key: z.string().min(1).max(64), commit_sha: z.string().min(7).max(64).optional() }).strict();
const AuditIdInput = z.object({ audit_id: z.string().min(1).max(128) }).strict();
const OverrideNoteInput = z.object({ audit_id: z.string().min(1).max(128), rationale: z.string().min(1) }).strict();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, `Invalid ${issue?.path.join('.') || 'input'}: ${issue?.message}`);
  }
  return parsed.data;
}

function safeError(error: unknown): { ok: false; error: Problem } {
  return { ok: false, error: toProblem(error) };
}

async function resolveAris(issueKey: string, deps: RovoDeps): Promise<{ aris: string[]; uncertainty: string | null }> {
  if (deps.resolveAris) {
    const aris = await deps.resolveAris(issueKey);
    return { aris, uncertainty: aris.length === 0 ? 'No organization context ARIs are available.' : null };
  }
  if (issueKey === FIXTURE_ISSUE_KEY) {
    const ctx = FIXTURE_DEMO.org_context;
    const aris = [ctx.issue_ari, ...ctx.adr_aris, ...ctx.goal_aris].filter(Boolean);
    return { aris, uncertainty: null };
  }
  return { aris: [], uncertainty: 'No organization context ARIs are available.' };
}

function findingRefs(findings: AuditFinding[]): string[] {
  return [...new Set(findings.map((finding) => finding.evidence_ref))];
}

export async function fetch_shard_summary(args: unknown, ctx: AuthContext, deps: RovoDeps): Promise<RovoResult<{
  shard_id: string;
  issue_key: string;
  commit_sha: string;
  state: string;
  allowed_files: string[];
  forbidden_files: string[];
  allowed_file_count: number;
  forbidden_file_count: number;
  repo_token_est: number;
  shard_token_est: number;
  reduction_pct: number;
  shard_hash: string;
  aris: string[];
  uncertainty: string | null;
}>> {
  try {
    const input = parse(FetchShardSummaryInput, args);
    await assertAsUserAccess(ctx, input.issue_key, deps.auth);
    const dataMode = deps.dataMode ?? 'FIXTURE';
    const commitSha = input.commit_sha ?? (dataMode === 'FIXTURE' ? FIXTURE_COMMIT_SHA : '');
    if (!commitSha) throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'commit_sha is required.');
    const shard = await buildOrGetShard(input.issue_key, commitSha, ctx, {
      repos: deps.repos,
      dataMode,
      now: deps.now ?? nowIso(),
      ...(deps.shardService ?? {}),
    });
    const { aris, uncertainty } = await resolveAris(input.issue_key, deps);
    return {
      ok: true,
      shard_id: shard.shard_id,
      issue_key: shard.issue_key,
      commit_sha: shard.commit_sha,
      state: shard.state,
      allowed_files: shard.allowed_files,
      forbidden_files: shard.forbidden_files,
      allowed_file_count: shard.allowed_files.length,
      forbidden_file_count: shard.forbidden_files.length,
      repo_token_est: shard.repo_token_est,
      shard_token_est: shard.shard_token_est,
      reduction_pct: shard.reduction_pct,
      shard_hash: shard.shard_hash,
      aris,
      uncertainty,
    };
  } catch (error) {
    return safeError(error);
  }
}

async function loadAuthorizedAudit(auditId: string, ctx: AuthContext, deps: RovoDeps): Promise<AuditRun> {
  const audit = deps.repos.getAuditById(auditId);
  if (!audit) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Audit not found.');
  await assertAsUserAccess(ctx, audit.issue_key, deps.auth);
  return {
    audit_id: audit.audit_id,
    issue_key: audit.issue_key,
    pr_id: audit.pr_id,
    commit_sha: audit.commit_sha,
    shard_id: audit.shard_id,
    trace_id: audit.trace_id,
    state: audit.state,
    findings: audit.findings,
    brief_text: audit.brief_text,
    brief_source: audit.brief_source,
    is_latest: audit.is_latest,
    created_at: audit.created_at,
    superseded_by_audit_id: audit.superseded_by_audit_id,
  };
}

export async function explain_audit_violations(args: unknown, ctx: AuthContext, deps: RovoDeps): Promise<RovoResult<{
  audit_id: string;
  state: string;
  findings: AuditFinding[];
  brief_text: string;
  evidence_refs: string[];
  aris: string[];
  uncertainty: string | null;
}>> {
  try {
    const input = parse(AuditIdInput, args);
    const audit = await loadAuthorizedAudit(input.audit_id, ctx, deps);
    const { aris, uncertainty } = await resolveAris(audit.issue_key, deps);
    return {
      ok: true,
      audit_id: audit.audit_id,
      state: audit.state,
      findings: audit.findings,
      brief_text: audit.brief_text,
      evidence_refs: findingRefs(audit.findings),
      aris,
      uncertainty: uncertainty ?? (audit.findings.length === 0 ? 'No findings are recorded for this audit.' : null),
    };
  } catch (error) {
    return safeError(error);
  }
}

export async function draft_pr_review_comment(args: unknown, ctx: AuthContext, deps: RovoDeps): Promise<RovoResult<{
  audit_id: string;
  comment_draft: string;
  cited_finding_ids: string[];
  aris: string[];
  uncertainty: string | null;
}>> {
  try {
    const input = parse(AuditIdInput, args);
    const audit = await loadAuthorizedAudit(input.audit_id, ctx, deps);
    const { aris, uncertainty } = await resolveAris(audit.issue_key, deps);
    const lines: string[] = [];
    lines.push(`Caliper audit ${audit.audit_id} for ${audit.issue_key} PR #${audit.pr_id} commit ${audit.commit_sha}.`);
    lines.push(`State: ${audit.state}. Brief source: ${audit.brief_source}.`);
    lines.push(`Shard: ${audit.shard_id}.`);
    if (audit.findings.length === 0) {
      lines.push('No findings are recorded for this audit.');
    } else {
      lines.push('Findings:');
      for (const finding of audit.findings) {
        lines.push(
          `- [${finding.severity}] ${finding.code} (${finding.finding_id}) target=${finding.target_path ?? 'none'} evidence=${finding.evidence_ref}`,
        );
      }
    }
    if (aris.length > 0) lines.push(`Context ARIs: ${aris.join(', ')}`);
    if (uncertainty) lines.push(`Uncertainty: ${uncertainty}`);
    lines.push('This is a draft only; no PR comment has been posted.');
    return {
      ok: true,
      audit_id: audit.audit_id,
      comment_draft: lines.join('\n'),
      cited_finding_ids: audit.findings.map((finding) => finding.finding_id),
      aris,
      uncertainty,
    };
  } catch (error) {
    return safeError(error);
  }
}

export async function request_override_note(args: unknown, ctx: AuthContext, deps: RovoDeps): Promise<RovoResult<{
  override_id: string;
  audit_id: string;
  state: 'REQUESTED';
  guidance: string;
}>> {
  try {
    const input = parse(OverrideNoteInput, args);
    const audit = await loadAuthorizedAudit(input.audit_id, ctx, deps);
    const override = requestOverride(deps.repos, {
      auditId: audit.audit_id,
      actor: ctx,
      rationale: input.rationale,
      now: deps.now ?? nowIso(),
    });
    return {
      ok: true,
      override_id: override.override_id,
      audit_id: override.audit_id,
      state: 'REQUESTED',
      guidance:
        'This request is pending. A different project administrator must review the findings and decide APPROVED or REJECTED with a recorded rationale.',
    };
  } catch (error) {
    return safeError(error);
  }
}

export const rovoActions = {
  fetch_shard_summary,
  explain_audit_violations,
  draft_pr_review_comment,
  request_override_note,
} as const;
