import { randomUUID } from 'node:crypto';
import type { Repositories } from '../storage/repositories.ts';
import type { A2AJobRecord } from '../shared/types.ts';
import type { DataMode } from '../shared/enums.ts';
import { A2AJobState, assertTransition } from '../shared/enums.ts';
import { CaliperError, ERROR_CODES, redactText } from '../shared/errors.ts';
import { canonicalJson, nowIso, sha256Hex } from '../shared/canonical.ts';
import { CALIPER_CAPS, getWorkspaceConfig } from '../config/workspaceConfig.ts';

export interface A2AResponse {
  ok: boolean;
  status: number;
  headers?: { get?(name: string): string | null };
  text(): Promise<string>;
}

export type A2AFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
    redirect: 'manual';
  },
) => Promise<A2AResponse>;

export interface A2ADeps {
  repos: RepositoriesLike;
  auditId?: string | null;
  allowedHosts?: string[];
  fetchImpl?: A2AFetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  now?: string;
  dataMode?: DataMode;
}

type RepositoriesLike = Pick<
  Repositories,
  'insertA2AJob' | 'updateA2AJob' | 'getA2AJob' | 'expiryFrom' | 'getWorkspaceConfigRow'
>;

export function validateA2AEndpoint(
  endpointUrl: string,
  allowedHosts: readonly string[],
): { ok: true; hostname: string } | { ok: false; code: string; message: string } {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return { ok: false, code: ERROR_CODES.UNSAFE_DESTINATION, message: 'A2A endpoint is not a valid URL.' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, code: ERROR_CODES.UNSAFE_DESTINATION, message: 'A2A endpoint must use HTTPS.' };
  }
  const hostname = url.hostname.toLowerCase();
  if (!allowedHosts.map((h) => h.toLowerCase()).includes(hostname)) {
    return { ok: false, code: ERROR_CODES.UNSAFE_DESTINATION, message: 'A2A endpoint host is not allowlisted.' };
  }
  if (isUnsafeHost(hostname)) {
    return { ok: false, code: ERROR_CODES.UNSAFE_DESTINATION, message: 'A2A endpoint targets a private or loopback address.' };
  }
  if (url.username || url.password) {
    return { ok: false, code: ERROR_CODES.UNSAFE_DESTINATION, message: 'A2A endpoint must not embed credentials.' };
  }
  return { ok: true, hostname };
}

function isUnsafeHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return true;
  if (hostname.includes(':')) {
    const lower = hostname.replace(/^\[|\]$/g, '');
    return (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe80') ||
      lower.startsWith('::ffff:127.')
    );
  }
  const parts = hostname.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const octets = parts.map(Number);
    if (octets.some((n) => n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  return false;
}

function hostOf(endpointUrl: string): string | null {
  try {
    return new URL(endpointUrl).hostname;
  } catch {
    return null;
  }
}

export async function dispatchA2AJob(
  endpointUrl: string,
  payload: unknown,
  deps: A2ADeps,
): Promise<A2AJobRecord> {
  const now = deps.now ?? nowIso();
  const dataMode = deps.dataMode ?? 'FIXTURE';
  const jobId = randomUUID();
  const requestDigest = sha256Hex(canonicalJson(payload ?? null));
  const expiresAt = deps.repos.expiryFrom(now);
  const makeRecord = (state: A2AJobState, fields: { response_digest?: string | null; error_code?: string | null } = {}): A2AJobRecord => ({
    job_id: jobId,
    audit_id: deps.auditId ?? null,
    endpoint_url: endpointUrl || null,
    state,
    created_at: now,
    updated_at: fields.error_code || fields.response_digest ? nowIso() : now,
    request_digest: requestDigest,
    response_digest: fields.response_digest ?? null,
    error_code: fields.error_code ?? null,
  });

  if (!endpointUrl || endpointUrl.trim().length === 0) {
    deps.repos.insertA2AJob({
      job_id: jobId,
      audit_id: deps.auditId ?? null,
      endpoint_host: null,
      state: A2AJobState.SKIPPED,
      request_digest: requestDigest,
      response_digest: null,
      error_code: null,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      data_mode: dataMode,
    });
    return makeRecord(A2AJobState.SKIPPED);
  }

  const allowedHosts =
    deps.allowedHosts ??
    getWorkspaceConfigFromRepos(deps.repos).a2a_allowed_hosts;
  const validation = validateA2AEndpoint(endpointUrl, allowedHosts);
  if (!validation.ok) {
    deps.repos.insertA2AJob({
      job_id: jobId,
      audit_id: deps.auditId ?? null,
      endpoint_host: hostOf(endpointUrl),
      state: A2AJobState.FAILED,
      request_digest: requestDigest,
      response_digest: null,
      error_code: validation.code,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      data_mode: dataMode,
    });
    return makeRecord(A2AJobState.FAILED, { error_code: validation.code });
  }

  deps.repos.insertA2AJob({
    job_id: jobId,
    audit_id: deps.auditId ?? null,
    endpoint_host: validation.hostname,
    state: A2AJobState.DISPATCHED,
    request_digest: requestDigest,
    response_digest: null,
    error_code: null,
    created_at: now,
    updated_at: now,
    expires_at: expiresAt,
    data_mode: dataMode,
  });

  const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as unknown as A2AFetch | undefined);
  if (!fetchImpl) {
    assertTransition('A2AConnectorJob', A2AJobState.DISPATCHED, A2AJobState.FAILED);
    deps.repos.updateA2AJob(jobId, A2AJobState.FAILED, now, { error_code: 'A2A_UNAVAILABLE' });
    return makeRecord(A2AJobState.FAILED, { error_code: 'A2A_UNAVAILABLE' });
  }

  const timeoutMs = deps.timeoutMs ?? CALIPER_CAPS.a2a_timeout_ms;
  const maxBytes = deps.maxResponseBytes ?? CALIPER_CAPS.a2a_max_response_bytes;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: A2AResponse;
  try {
    response = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload ?? {}),
      signal: controller.signal,
      redirect: 'manual',
    });
  } catch (error) {
    clearTimeout(timer);
    const aborted = error instanceof Error && (error.name === 'AbortError' || /abort|timeout/i.test(error.message));
    const code = aborted ? ERROR_CODES.DEPENDENCY_TIMEOUT : 'A2A_DISPATCH_ERROR';
    deps.repos.updateA2AJob(jobId, A2AJobState.FAILED, now, { error_code: code });
    return makeRecord(A2AJobState.FAILED, { error_code: code });
  }
  clearTimeout(timer);

  if (response.status >= 300 && response.status < 400) {
    deps.repos.updateA2AJob(jobId, A2AJobState.FAILED, now, { error_code: 'REDIRECT_BLOCKED' });
    return makeRecord(A2AJobState.FAILED, { error_code: 'REDIRECT_BLOCKED' });
  }
  assertTransition('A2AConnectorJob', A2AJobState.DISPATCHED, A2AJobState.STREAMING);
  deps.repos.updateA2AJob(jobId, A2AJobState.STREAMING, now);
  if (!response.ok) {
    assertTransition('A2AConnectorJob', A2AJobState.STREAMING, A2AJobState.FAILED);
    deps.repos.updateA2AJob(jobId, A2AJobState.FAILED, now, { error_code: 'A2A_HTTP_ERROR' });
    return makeRecord(A2AJobState.FAILED, { error_code: 'A2A_HTTP_ERROR' });
  }
  let text = '';
  try {
    text = await response.text();
  } catch {
    deps.repos.updateA2AJob(jobId, A2AJobState.FAILED, now, { error_code: 'A2A_MALFORMED_RESPONSE' });
    return makeRecord(A2AJobState.FAILED, { error_code: 'A2A_MALFORMED_RESPONSE' });
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    assertTransition('A2AConnectorJob', A2AJobState.STREAMING, A2AJobState.FAILED);
    deps.repos.updateA2AJob(jobId, A2AJobState.FAILED, now, { error_code: ERROR_CODES.SIZE_LIMIT_EXCEEDED });
    return makeRecord(A2AJobState.FAILED, { error_code: ERROR_CODES.SIZE_LIMIT_EXCEEDED });
  }
  const responseDigest = sha256Hex(text);
  assertTransition('A2AConnectorJob', A2AJobState.STREAMING, A2AJobState.COMPLETED);
  deps.repos.updateA2AJob(jobId, A2AJobState.COMPLETED, now, { response_digest: responseDigest });
  return makeRecord(A2AJobState.COMPLETED, { response_digest: responseDigest });
}

function getWorkspaceConfigFromRepos(repos: RepositoriesLike): { a2a_allowed_hosts: string[] } {
  const row = repos.getWorkspaceConfigRow();
  if (!row) return { a2a_allowed_hosts: [] };
  try {
    const parsed = JSON.parse(String(row.a2a_allowed_hosts_json ?? '[]'));
    return { a2a_allowed_hosts: Array.isArray(parsed) ? parsed.filter((h): h is string => typeof h === 'string') : [] };
  } catch {
    return { a2a_allowed_hosts: [] };
  }
}

export function redactedA2AError(error: unknown): CaliperError {
  if (error instanceof CaliperError) return new CaliperError(error.code, redactText(error.detail), { status: error.status });
  return new CaliperError(ERROR_CODES.INTERNAL_ERROR, 'A2A dispatch failed.');
}
