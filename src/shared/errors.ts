import type { Problem } from './types.ts';

export const ERROR_CODES = {
  AUTH_UNAUTHENTICATED: 'AUTH_UNAUTHENTICATED',
  AUTH_FORBIDDEN: 'AUTH_FORBIDDEN',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  DEPENDENCY_TIMEOUT: 'DEPENDENCY_TIMEOUT',
  STORAGE_ERROR: 'STORAGE_ERROR',
  AUDIT_ALREADY_FINALIZED_FOR_COMMIT: 'AUDIT_ALREADY_FINALIZED_FOR_COMMIT',
  RATE_LIMITED: 'RATE_LIMITED',
  ISSUE_LINK_NOT_FOUND: 'ISSUE_LINK_NOT_FOUND',
  ISSUE_LINK_AMBIGUOUS: 'ISSUE_LINK_AMBIGUOUS',
  ISSUE_NOT_VISIBLE: 'ISSUE_NOT_VISIBLE',
  NOT_AUTHORIZED: 'NOT_AUTHORIZED',
  SIZE_LIMIT_EXCEEDED: 'SIZE_LIMIT_EXCEEDED',
  UNSAFE_DESTINATION: 'UNSAFE_DESTINATION',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  AUTH_UNAUTHENTICATED: 401,
  AUTH_FORBIDDEN: 403,
  ISSUE_NOT_VISIBLE: 403,
  NOT_AUTHORIZED: 403,
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  ISSUE_LINK_NOT_FOUND: 404,
  CONFLICT: 409,
  ISSUE_LINK_AMBIGUOUS: 409,
  AUDIT_ALREADY_FINALIZED_FOR_COMMIT: 409,
  PAYLOAD_TOO_LARGE: 413,
  SIZE_LIMIT_EXCEEDED: 413,
  DEPENDENCY_TIMEOUT: 504,
  STORAGE_ERROR: 500,
  RATE_LIMITED: 429,
  UNSAFE_DESTINATION: 400,
  INTERNAL_ERROR: 500,
};

let correlationCounter = 0;

export function newCorrelationId(): string {
  correlationCounter += 1;
  return `cal-${Date.now().toString(36)}-${correlationCounter.toString(36)}`;
}

export class CaliperError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: string;
  readonly correlationId: string;
  readonly title: string;
  readonly extra: Record<string, unknown> | undefined;

  constructor(
    code: string,
    detail: string,
    options: {
      status?: number;
      correlationId?: string;
      title?: string;
      extra?: Record<string, unknown>;
    } = {},
  ) {
    super(detail);
    this.name = 'CaliperError';
    this.code = code;
    this.status = options.status ?? STATUS_BY_CODE[code] ?? 500;
    this.detail = detail;
    this.correlationId = options.correlationId ?? newCorrelationId();
    this.title = options.title ?? humanTitle(code);
    this.extra = options.extra;
  }

  toProblem(): Problem & { existing_audit?: unknown } {
    const problem: Problem & { existing_audit?: unknown } = {
      type: `https://caliper.local/problems/${this.code.toLowerCase()}`,
      title: this.title,
      status: this.status,
      code: this.code,
      detail: redactText(this.detail),
      correlation_id: this.correlationId,
    };
    if (this.extra?.existing_audit !== undefined) {
      problem.existing_audit = this.extra.existing_audit;
    }
    return problem;
  }
}

function humanTitle(code: string): string {
  switch (code) {
    case 'AUTH_UNAUTHENTICATED':
      return 'Authentication required';
    case 'AUTH_FORBIDDEN':
    case 'NOT_AUTHORIZED':
    case 'ISSUE_NOT_VISIBLE':
      return 'Access denied';
    case 'INVALID_ARGUMENT':
      return 'Invalid request';
    case 'NOT_FOUND':
    case 'ISSUE_LINK_NOT_FOUND':
      return 'Not found';
    case 'CONFLICT':
    case 'ISSUE_LINK_AMBIGUOUS':
    case 'AUDIT_ALREADY_FINALIZED_FOR_COMMIT':
      return 'Conflict';
    case 'PAYLOAD_TOO_LARGE':
    case 'SIZE_LIMIT_EXCEEDED':
      return 'Payload too large';
    case 'DEPENDENCY_TIMEOUT':
      return 'Dependency timed out';
    case 'STORAGE_ERROR':
      return 'Storage error';
    case 'RATE_LIMITED':
      return 'Rate limit exceeded';
    case 'UNSAFE_DESTINATION':
      return 'Unsafe destination';
    default:
      return 'Internal error';
  }
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/gi,
  /\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghs|glpat|atlassian|ATATT)[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
];

export function redactText(input: string): string {
  let output = input.replace(/\r?\n\s*at\s+.*$/gm, '').trim();
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  if (output.length > 600) output = `${output.slice(0, 600)}…`;
  return output;
}

export function toProblem(error: unknown): Problem {
  if (error instanceof CaliperError) return error.toProblem();
  return new CaliperError(ERROR_CODES.INTERNAL_ERROR, 'An internal error occurred.').toProblem();
}

export function errorEnvelope(error: unknown): {
  ok: false;
  status: number;
  body: Problem;
} {
  const problem = toProblem(error);
  return { ok: false, status: problem.status, body: problem };
}
