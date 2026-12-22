import type { AuditFinding, TracePayload, TraceStep } from '../shared/types.ts';
import { FindingSeverity } from '../shared/enums.ts';
import { normalizeRepoPath } from '../shared/paths.ts';
import { compareUtf8 } from '../reposhard/compressionMetrics.ts';
import { makeFinding } from './boundaryDiff.ts';

export const MUTATING_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'create_file',
  'delete_file',
  'move_file',
]);
export const CODE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.py'] as const;
export const REPEATED_FAILURE_THRESHOLD = 3;
export const FILE_EDIT_THRASH_THRESHOLD = 4;

function normalizedTarget(step: TraceStep): string | null {
  if (step.target_path === null) return null;
  const normalized = normalizeRepoPath(step.target_path);
  return normalized.ok ? normalized.path : step.target_path;
}

function isMutatingSuccess(step: TraceStep): boolean {
  return step.status === 'OK' && MUTATING_TOOLS.has(step.tool.toLowerCase());
}

export function detectTraceAnomalies(trace: TracePayload): AuditFinding[] {
  const findings: AuditFinding[] = [];

  const failureGroups = new Map<
    string,
    { tool: string; targetPath: string | null; errorCode: string | null; indices: number[] }
  >();
  for (const step of trace.steps) {
    if (step.status !== 'ERROR') continue;
    const targetPath = normalizedTarget(step);
    const key = JSON.stringify([step.tool, targetPath, step.error_code]);
    const group = failureGroups.get(key) ?? {
      tool: step.tool,
      targetPath,
      errorCode: step.error_code,
      indices: [],
    };
    group.indices.push(step.step_idx);
    failureGroups.set(key, group);
  }
  const repeated = [...failureGroups.values()]
    .filter((group) => group.indices.length >= REPEATED_FAILURE_THRESHOLD)
    .sort((a, b) => {
      return (
        compareUtf8(a.tool, b.tool) ||
        compareUtf8(a.targetPath ?? '', b.targetPath ?? '') ||
        compareUtf8(a.errorCode ?? '', b.errorCode ?? '')
      );
    });
  for (const group of repeated) {
    const indices = [...group.indices].sort((a, b) => a - b);
    const evidenceRef = `trace:${trace.trace_id}#steps:${indices.join(',')}`;
    findings.push(
      makeFinding(
        'REPEATED_TOOL_FAILURE',
        FindingSeverity.WARN,
        group.targetPath,
        evidenceRef,
        `Tool ${group.tool} failed ${indices.length} times on ${group.targetPath ?? 'no path'}${
          group.errorCode ? ` with ${group.errorCode}` : ''
        }.`,
      ),
    );
  }

  const thrashGroups = new Map<string, number[]>();
  for (const step of trace.steps) {
    if (!isMutatingSuccess(step)) continue;
    const normalized = step.target_path === null ? null : normalizeRepoPath(step.target_path);
    if (!normalized || !normalized.ok) continue;
    const indices = thrashGroups.get(normalized.path) ?? [];
    indices.push(step.step_idx);
    thrashGroups.set(normalized.path, indices);
  }
  const thrash = [...thrashGroups.entries()]
    .filter(([, indices]) => indices.length >= FILE_EDIT_THRASH_THRESHOLD)
    .sort(([a], [b]) => compareUtf8(a, b));
  for (const [path, indices] of thrash) {
    const sortedIndices = [...indices].sort((a, b) => a - b);
    findings.push(
      makeFinding(
        'FILE_EDIT_THRASH',
        FindingSeverity.WARN,
        path,
        `trace:${trace.trace_id}#steps:${sortedIndices.join(',')}`,
        `File was modified ${sortedIndices.length} times in one trace: ${path}`,
      ),
    );
  }

  const codeMutations = trace.steps.filter((step) => {
    if (!isMutatingSuccess(step) || step.target_path === null) return false;
    const normalized = normalizeRepoPath(step.target_path);
    if (!normalized.ok) return false;
    return CODE_EXTENSIONS.some((ext) => normalized.path.endsWith(ext));
  });
  const hasTestStep = trace.tests_run.some((entry) => entry.trim().length > 0);
  if (codeMutations.length > 0 && !hasTestStep) {
    const indices = codeMutations.map((step) => step.step_idx).sort((a, b) => a - b);
    findings.push(
      makeFinding(
        'CODE_CHANGED_WITHOUT_TESTS',
        FindingSeverity.BLOCK,
        null,
        `trace:${trace.trace_id}#steps:${indices.join(',')}#tests`,
        'Code files were changed but no tests were run.',
      ),
    );
  }

  return findings;
}
