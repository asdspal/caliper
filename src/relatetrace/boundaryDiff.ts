import type { AuditFinding, ShardSnapshot, TracePayload } from '../shared/types.ts';
import { FindingSeverity } from '../shared/enums.ts';
import { sha256Hex, stableId } from '../shared/canonical.ts';
import { normalizeRepoPath, pathMatchesBoundary } from '../shared/paths.ts';
import { compareUtf8 } from '../reposhard/compressionMetrics.ts';

export type BoundaryClassification = 'IN_SHARD' | 'OUT_OF_SHARD' | 'FORBIDDEN_TEAM_BOUNDARY';

export interface ClassifiedPath {
  raw_path: string;
  normalized_path: string | null;
  valid: boolean;
  classification: BoundaryClassification;
  evidence_ref: string;
}

export function normalizePath(raw: unknown): { ok: true; path: string } | { ok: false; reason: string } {
  return normalizeRepoPath(raw);
}

function evidenceRefForPath(trace: TracePayload, rawPath: string, normalizedPath: string | null): string {
  const matchingSteps = trace.steps.filter((step) => {
    if (step.target_path === null) return false;
    if (step.target_path === rawPath) return true;
    const normalized = normalizeRepoPath(step.target_path);
    return normalized.ok && normalizedPath !== null && normalized.path === normalizedPath;
  });
  if (matchingSteps.length > 0) {
    const indices = matchingSteps.map((step) => step.step_idx).sort((a, b) => a - b);
    return `trace:${trace.trace_id}#steps:${indices.join(',')}`;
  }
  return `trace:${trace.trace_id}`;
}

export function classifyTouchedPaths(trace: TracePayload, shard: ShardSnapshot): ClassifiedPath[] {
  const allowed = new Set(
    shard.allowed_files
      .map((path) => normalizeRepoPath(path))
      .filter((r): r is { ok: true; path: string } => r.ok)
      .map((r) => r.path),
  );
  const forbiddenFiles = shard.forbidden_files
    .map((path) => normalizeRepoPath(path))
    .filter((r): r is { ok: true; path: string } => r.ok)
    .map((r) => r.path);

  const rawPaths: string[] = [];
  for (const path of trace.files_touched) rawPaths.push(path);
  for (const step of trace.steps) {
    if (step.target_path !== null) rawPaths.push(step.target_path);
  }

  const results = new Map<string, ClassifiedPath>();
  for (const raw of rawPaths) {
    const normalized = normalizeRepoPath(raw);
    if (!normalized.ok) {
      const key = `invalid:${raw}`;
      if (results.has(key)) continue;
      results.set(key, {
        raw_path: raw,
        normalized_path: null,
        valid: false,
        classification: 'FORBIDDEN_TEAM_BOUNDARY',
        evidence_ref: evidenceRefForPath(trace, raw, null),
      });
      continue;
    }
    const path = normalized.path;
    if (results.has(path)) continue;
    const isForbidden = forbiddenFiles.some((boundary) => pathMatchesBoundary(path, boundary));
    const classification: BoundaryClassification = isForbidden
      ? 'FORBIDDEN_TEAM_BOUNDARY'
      : allowed.has(path)
        ? 'IN_SHARD'
        : 'OUT_OF_SHARD';
    results.set(path, {
      raw_path: raw,
      normalized_path: path,
      valid: true,
      classification,
      evidence_ref: evidenceRefForPath(trace, raw, path),
    });
  }

  return [...results.values()].sort((a, b) => {
    const left = a.normalized_path ?? a.raw_path;
    const right = b.normalized_path ?? b.raw_path;
    const byPath = compareUtf8(left, right);
    if (byPath !== 0) return byPath;
    return compareUtf8(a.classification, b.classification);
  });
}

export function makeFinding(
  code: string,
  severity: FindingSeverity,
  targetPath: string | null,
  evidenceRef: string,
  message: string,
): AuditFinding {
  return {
    finding_id: stableId('finding', code, severity, targetPath ?? '', evidenceRef),
    code,
    severity,
    target_path: targetPath,
    evidence_ref: evidenceRef,
    message,
  };
}

export function diffTraceAgainstShard(trace: TracePayload, shard: ShardSnapshot): AuditFinding[] {
  const classified = classifyTouchedPaths(trace, shard);
  const findings: AuditFinding[] = [];
  for (const item of classified) {
    if (!item.valid) {
      findings.push(
        makeFinding(
          'INVALID_TRACE_PATH',
          FindingSeverity.BLOCK,
          item.raw_path,
          item.evidence_ref,
          `Touched path is invalid and fails closed: ${item.raw_path}`,
        ),
      );
      continue;
    }
    if (item.classification === 'FORBIDDEN_TEAM_BOUNDARY') {
      findings.push(
        makeFinding(
          'FORBIDDEN_TEAM_BOUNDARY',
          FindingSeverity.BLOCK,
          item.normalized_path,
          item.evidence_ref,
          `Touched path crosses a forbidden team boundary: ${item.normalized_path}`,
        ),
      );
      continue;
    }
    if (item.classification === 'OUT_OF_SHARD') {
      findings.push(
        makeFinding(
          'OUT_OF_SHARD',
          FindingSeverity.WARN,
          item.normalized_path,
          item.evidence_ref,
          `Touched path is outside the bounded shard: ${item.normalized_path}`,
        ),
      );
    }
  }
  return findings;
}

export function evidenceDigest(findings: AuditFinding[]): string {
  return sha256Hex(findings.map((f) => f.finding_id).join('|'));
}
