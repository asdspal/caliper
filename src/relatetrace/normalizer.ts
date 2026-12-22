import type { TracePayload, TraceStep } from '../shared/types.ts';
import { TraceRunState } from '../shared/enums.ts';
import { canonicalJson, sha256Hex, stableId } from '../shared/canonical.ts';

const MAX_BYTES_DEFAULT = 262144;
const ALLOWED_INPUT_KEYS = new Set([
  'issue_key',
  'pr_id',
  'commit_sha',
  'agent_name',
  'steps',
  'files_touched',
  'tests_run',
  'tokens_used',
]);
const ALLOWED_STEP_KEYS = new Set(['step_idx', 'tool', 'target_path', 'status', 'error_code', 'tokens']);

export interface NormalizedTraceResult {
  valid: boolean;
  trace: TracePayload;
  reason?: string;
}

export function mapToolCallsToSteps(toolCalls: unknown): TraceStep[] | null {
  if (!Array.isArray(toolCalls)) return null;
  const steps: TraceStep[] = [];
  for (let i = 0; i < toolCalls.length; i += 1) {
    const item = toolCalls[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const targetPath = record.target_path ?? record.path ?? null;
    const errorCode = record.error_code ?? null;
    steps.push({
      step_idx: typeof record.step_idx === 'number' ? record.step_idx : i,
      tool: String(record.tool ?? record.name ?? ''),
      target_path: targetPath === null || targetPath === undefined ? null : String(targetPath),
      status: record.status === 'ERROR' ? 'ERROR' : 'OK',
      error_code: errorCode === null || errorCode === undefined ? null : String(errorCode),
      tokens: typeof record.tokens === 'number' ? record.tokens : 0,
    });
  }
  return steps;
}

export function normalizeTrace(
  rawInput: unknown,
  options: { now?: string; maxBytes?: number } = {},
): TracePayload {
  return normalizeTraceDetailed(rawInput, options).trace;
}

export function normalizeTraceDetailed(
  rawInput: unknown,
  options: { now?: string; maxBytes?: number } = {},
): NormalizedTraceResult {
  const now = options.now ?? new Date().toISOString();
  const maxBytes = options.maxBytes ?? MAX_BYTES_DEFAULT;

  let rawRecord: Record<string, unknown> = {};
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    rawRecord = { ...(rawInput as Record<string, unknown>) };
  }
  if ('tool_calls' in rawRecord) {
    if (!('steps' in rawRecord)) {
      const mapped = mapToolCallsToSteps(rawRecord.tool_calls);
      if (mapped !== null) rawRecord.steps = mapped;
    }
    delete rawRecord.tool_calls;
  }

  const serialized = safeSerialize(rawInput);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  const fallbackFields = {
    issue_key: typeof rawRecord.issue_key === 'string' ? rawRecord.issue_key : '',
    pr_id: typeof rawRecord.pr_id === 'string' ? rawRecord.pr_id : '',
    commit_sha: typeof rawRecord.commit_sha === 'string' ? rawRecord.commit_sha : '',
    agent_name: typeof rawRecord.agent_name === 'string' ? rawRecord.agent_name : '',
  };

  if (byteLength > maxBytes) {
    return rejected(fallbackFields, rawRecord, now, `PAYLOAD_TOO_LARGE: ${byteLength} > ${maxBytes}`);
  }

  const error = validateInputShape(rawRecord);
  if (error) {
    return rejected(fallbackFields, rawRecord, now, error);
  }

  const canonical = rawRecord as {
    issue_key: string;
    pr_id: string;
    commit_sha: string;
    agent_name: string;
    steps: TraceStep[];
    files_touched: string[];
    tests_run: string[];
    tokens_used: number;
  };
  const digest = computeTraceDigest(canonical);
  const traceId = stableId('trace', canonical.issue_key, canonical.pr_id, canonical.commit_sha, digest);
  const trace: TracePayload = {
    trace_id: traceId,
    issue_key: canonical.issue_key,
    pr_id: canonical.pr_id,
    commit_sha: canonical.commit_sha,
    agent_name: canonical.agent_name,
    trace_digest: digest,
    state: TraceRunState.ACCEPTED,
    steps: canonical.steps.map((step) => ({ ...step })),
    files_touched: [...canonical.files_touched],
    tests_run: [...canonical.tests_run],
    tokens_used: canonical.tokens_used,
    received_at: now,
  };
  return { valid: true, trace };
}

function rejected(
  fields: { issue_key: string; pr_id: string; commit_sha: string; agent_name: string },
  rawRecord: Record<string, unknown>,
  now: string,
  reason: string,
): NormalizedTraceResult {
  const digest = sha256Hex(canonicalJson({ rejected: true, raw: rawRecord }));
  const traceId = stableId('trace_rejected', fields.issue_key, fields.pr_id, fields.commit_sha, digest);
  const trace: TracePayload = {
    trace_id: traceId,
    issue_key: fields.issue_key,
    pr_id: fields.pr_id,
    commit_sha: fields.commit_sha,
    agent_name: fields.agent_name,
    trace_digest: digest,
    state: TraceRunState.REJECTED,
    steps: [],
    files_touched: [],
    tests_run: [],
    tokens_used: 0,
    received_at: now,
    rejection_reason: reason,
  };
  return { valid: false, trace, reason };
}

export function validateInputShape(record: Record<string, unknown>): string | null {
  for (const key of Object.keys(record)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) return `Unexpected field: ${key}`;
  }
  if (!isStringLength(record.issue_key, 1, 64)) return 'issue_key must be a string of length 1..64';
  if (!isStringLength(record.pr_id, 1, 64)) return 'pr_id must be a string of length 1..64';
  if (!isStringLength(record.commit_sha, 7, 64)) return 'commit_sha must be a string of length 7..64';
  if (!isStringLength(record.agent_name, 1, 128)) return 'agent_name must be a string of length 1..128';
  if (!Array.isArray(record.steps)) return 'steps must be an array';
  if (!Array.isArray(record.files_touched)) return 'files_touched must be an array';
  if (!Array.isArray(record.tests_run)) return 'tests_run must be an array';
  if (!Number.isInteger(record.tokens_used) || (record.tokens_used as number) < 0) {
    return 'tokens_used must be a non-negative integer';
  }
  for (const file of record.files_touched) {
    if (typeof file !== 'string' || file.length > 2048) return 'files_touched entries must be strings <= 2048';
  }
  for (const test of record.tests_run) {
    if (typeof test !== 'string' || test.length > 512) return 'tests_run entries must be strings <= 512';
  }
  for (const [index, step] of (record.steps as unknown[]).entries()) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return `steps[${index}] must be an object`;
    const s = step as Record<string, unknown>;
    for (const key of Object.keys(s)) {
      if (!ALLOWED_STEP_KEYS.has(key)) return `steps[${index}] unexpected field: ${key}`;
    }
    if (!Number.isInteger(s.step_idx) || (s.step_idx as number) < 0) return `steps[${index}].step_idx invalid`;
    if (!isStringLength(s.tool, 1, 128)) return `steps[${index}].tool invalid`;
    if (!(s.target_path === null || (typeof s.target_path === 'string' && s.target_path.length <= 2048))) {
      return `steps[${index}].target_path invalid`;
    }
    if (s.status !== 'OK' && s.status !== 'ERROR') return `steps[${index}].status invalid`;
    if (!(s.error_code === null || (typeof s.error_code === 'string' && s.error_code.length <= 128))) {
      return `steps[${index}].error_code invalid`;
    }
    if (!Number.isInteger(s.tokens) || (s.tokens as number) < 0) return `steps[${index}].tokens invalid`;
  }
  return null;
}

function isStringLength(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function safeSerialize(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

export function computeTraceDigest(input: {
  issue_key: string;
  pr_id: string;
  commit_sha: string;
  agent_name: string;
  steps: TraceStep[];
  files_touched: string[];
  tests_run: string[];
  tokens_used: number;
}): string {
  return sha256Hex(
    canonicalJson({
      issue_key: input.issue_key,
      pr_id: input.pr_id,
      commit_sha: input.commit_sha,
      agent_name: input.agent_name,
      steps: input.steps,
      files_touched: input.files_touched,
      tests_run: input.tests_run,
      tokens_used: input.tokens_used,
    }),
  );
}
