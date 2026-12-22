import type { Repositories } from '../storage/repositories.ts';
import type { AuditRunInternal, AuditFinding } from '../shared/types.ts';
import type { AuditRunState } from '../shared/enums.ts';
import { assertTransition, InvalidTransitionError } from '../shared/enums.ts';
import { canonicalJson, sha256Hex } from '../shared/canonical.ts';

export { assertTransition, InvalidTransitionError };

export interface IntegrityEvent {
  prev: string;
  from: string;
  to: string;
  at: string;
  hash: string;
}

export function readIntegrityEvents(audit: AuditRunInternal): IntegrityEvent[] {
  try {
    const parsed = JSON.parse(audit.integrity_events_json);
    return Array.isArray(parsed) ? (parsed as IntegrityEvent[]) : [];
  } catch {
    return [];
  }
}

export function nextIntegrity(
  audit: AuditRunInternal,
  toState: string,
  at: string,
): { integrity_events_json: string; integrity_hash: string } {
  const events = readIntegrityEvents(audit);
  const prev = audit.integrity_hash;
  const base = { prev, from: audit.state, to: toState, at };
  const event: IntegrityEvent = { ...base, hash: sha256Hex(canonicalJson(base)) };
  const nextEvents = [...events, event];
  return { integrity_events_json: canonicalJson(nextEvents), integrity_hash: sha256Hex(canonicalJson(nextEvents)) };
}

export interface AuditTransitionPatch {
  trace_id?: string | null;
  findings?: AuditFinding[];
  brief_text?: string;
  brief_source?: string;
  is_latest?: boolean;
  superseded_by_audit_id?: string | null;
}

export type TransitionResult =
  | { ok: true; audit: AuditRunInternal }
  | { ok: false; reason: 'CAS_CONFLICT' | 'NOT_FOUND'; audit: AuditRunInternal | null };

export function transitionAuditCas(
  repos: Repositories,
  auditId: string,
  toState: AuditRunState,
  patch: AuditTransitionPatch,
  now: string,
  maxAttempts = 3,
): TransitionResult {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = repos.getAuditById(auditId);
    if (!current) return { ok: false, reason: 'NOT_FOUND', audit: null };
    assertTransition('AuditRun', current.state, toState);
    const integrity = nextIntegrity(current, toState, now);
    const changes = repos.updateAuditCas(auditId, current.integrity_hash, {
      state: toState,
      trace_id: patch.trace_id !== undefined ? patch.trace_id : current.trace_id,
      findings: patch.findings !== undefined ? patch.findings : current.findings,
      brief_text: patch.brief_text !== undefined ? patch.brief_text : current.brief_text,
      brief_source: patch.brief_source !== undefined ? patch.brief_source : current.brief_source,
      is_latest: patch.is_latest !== undefined ? patch.is_latest : current.is_latest,
      superseded_by_audit_id:
        patch.superseded_by_audit_id !== undefined ? patch.superseded_by_audit_id : current.superseded_by_audit_id,
      integrity_events_json: integrity.integrity_events_json,
      integrity_hash: integrity.integrity_hash,
    });
    if (changes === 1) {
      const updated = repos.getAuditById(auditId);
      if (updated) return { ok: true, audit: updated };
    }
  }
  const fresh = repos.getAuditById(auditId);
  return { ok: false, reason: fresh ? 'CAS_CONFLICT' : 'NOT_FOUND', audit: fresh };
}
