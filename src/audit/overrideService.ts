import { randomUUID } from 'node:crypto';
import type { Repositories } from '../storage/repositories.ts';
import { toPublicAudit } from '../storage/repositories.ts';
import type { AuditRun, AuthContext, OverrideRequest } from '../shared/types.ts';
import { AuditRunState, OverrideState } from '../shared/enums.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { addDaysIso, nowIso } from '../shared/canonical.ts';
import { CALIPER_CAPS } from '../config/workspaceConfig.ts';
import { transitionAuditCas } from './stateMachine.ts';

export interface RequestOverrideInput {
  auditId: string;
  actor: AuthContext;
  rationale: string;
  now?: string;
  expiryDays?: number;
}

export interface DecideOverrideInput {
  overrideId: string;
  decision: 'APPROVED' | 'REJECTED';
  actor: AuthContext;
  rationale: string;
  now?: string;
  canAdministerProject: boolean | ((actor: AuthContext, issueKey: string) => boolean | Promise<boolean>);
}

function requireUser(actor: AuthContext, action: string): { accountId: string } {
  if (actor.kind !== 'user' || !actor.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, `A signed-in user is required to ${action}.`);
  }
  return { accountId: actor.accountId };
}

export function requestOverride(repos: Repositories, input: RequestOverrideInput): OverrideRequest {
  const actor = requireUser(input.actor, 'request an override');
  const now = input.now ?? nowIso();
  const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : '';
  if (rationale.length < 12) {
    throw new CaliperError(
      ERROR_CODES.INVALID_ARGUMENT,
      'Override rationale must be at least 12 non-whitespace characters.',
    );
  }
  const audit = repos.getAuditById(input.auditId);
  if (!audit) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Audit not found.');
  if (audit.state !== AuditRunState.VIOLATION_BLOCKED) {
    throw new CaliperError(ERROR_CODES.CONFLICT, 'Overrides can only be requested for a blocked audit.');
  }
  const existing = repos.findRequestedOverride(input.auditId, actor.accountId, rationale);
  if (existing) return existing;
  const expiryDays = input.expiryDays ?? CALIPER_CAPS.override_expiry_days;
  const override: OverrideRequest = {
    override_id: randomUUID(),
    audit_id: input.auditId,
    requested_by: actor.accountId,
    decided_by: null,
    rationale,
    state: OverrideState.REQUESTED,
    created_at: now,
    decided_at: null,
  };
  return repos.insertOverride({
    ...override,
    expires_at: addDaysIso(now, expiryDays),
    data_mode: audit.data_mode,
  });
}

export function expireStaleOverrides(repos: Repositories, now: string, limit = 100): number {
  const expired = repos.listExpiredOverrides(now, limit).filter((o) => o.state === OverrideState.REQUESTED);
  let count = 0;
  for (const override of expired) {
    const changes = repos.updateOverrideDecision(override.override_id, OverrideState.EXPIRED, null, null);
    if (changes > 0) count += 1;
  }
  return count;
}

export async function decideOverride(repos: Repositories, input: DecideOverrideInput): Promise<AuditRun> {
  const actor = requireUser(input.actor, 'decide an override');
  const now = input.now ?? nowIso();
  const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : '';
  if (rationale.length === 0) {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'A decision rationale is required.');
  }
  const override = repos.getOverrideById(input.overrideId);
  if (!override) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Override request not found.');
  if (override.state === OverrideState.REQUESTED && override.expires_at <= now) {
    repos.updateOverrideDecision(override.override_id, OverrideState.EXPIRED, null, null);
    throw new CaliperError(ERROR_CODES.CONFLICT, 'Override request has expired.');
  }
  if (override.state !== OverrideState.REQUESTED) {
    throw new CaliperError(ERROR_CODES.CONFLICT, 'Override request is no longer pending.');
  }
  if (override.requested_by === actor.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'A requester cannot decide their own override.');
  }
  const audit = repos.getAuditById(override.audit_id);
  if (!audit) throw new CaliperError(ERROR_CODES.NOT_FOUND, 'Audit not found.');
  const adminResult =
    typeof input.canAdministerProject === 'function'
      ? await input.canAdministerProject(input.actor, audit.issue_key)
      : input.canAdministerProject;
  if (!adminResult) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Project administrator permission is required.');
  }
  if (input.decision === 'APPROVED') {
    if (audit.state !== AuditRunState.VIOLATION_BLOCKED) {
      throw new CaliperError(ERROR_CODES.CONFLICT, 'Only a VIOLATION_BLOCKED audit can be approved.');
    }
    const result = repos.transaction(() => {
      const transition = transitionAuditCas(
        repos,
        audit.audit_id,
        AuditRunState.OVERRIDE_APPROVED,
        { findings: audit.findings, brief_text: audit.brief_text, brief_source: audit.brief_source },
        now,
      );
      if (!transition.ok || !transition.audit) {
        throw new CaliperError(ERROR_CODES.CONFLICT, 'Audit changed concurrently; re-read and retry.');
      }
      const changes = repos.updateOverrideDecision(
        override.override_id,
        OverrideState.APPROVED,
        actor.accountId,
        now,
      );
      if (changes !== 1) {
        throw new CaliperError(ERROR_CODES.CONFLICT, 'Override changed concurrently; re-read and retry.');
      }
      return transition.audit;
    });
    return toPublicAudit(result);
  }
  const changes = repos.updateOverrideDecision(override.override_id, OverrideState.REJECTED, actor.accountId, now);
  if (changes !== 1) {
    throw new CaliperError(ERROR_CODES.CONFLICT, 'Override changed concurrently; re-read and retry.');
  }
  return toPublicAudit(audit);
}
