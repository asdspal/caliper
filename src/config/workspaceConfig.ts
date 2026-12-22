import type { Repositories } from '../storage/repositories.ts';
import type { AuthContext, WorkspaceConfig } from '../shared/types.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { nowIso } from '../shared/canonical.ts';

export const CALIPER_CAPS = {
  shard_token_budget: 12000,
  trace_payload_bytes_max: 262144,
  repo_tree_entries_max: 10000,
  repo_tree_response_bytes_max: 4194304,
  repo_selected_blob_bytes_max: 10485760,
  pr_diff_bytes_max: 5242880,
  twg_timeout_ms: 2500,
  bitbucket_timeout_ms: 5000,
  missing_trace_deadline_hours: 24,
  audit_retention_days: 30,
  override_expiry_days: 7,
  a2a_timeout_ms: 10000,
  a2a_max_response_bytes: 262144,
  llm_timeout_ms: 8000,
  llm_default_token_cap: 4096,
  llm_max_output_tokens: 1024,
} as const;

export const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfig = {
  llm_enabled: false,
  llm_token_cap: CALIPER_CAPS.llm_default_token_cap,
  bitbucket_base_url: 'https://api.bitbucket.org/2.0',
  a2a_endpoint_url: '',
  a2a_allowed_hosts: [],
};

const ALLOWED_UPDATE_KEYS = new Set([
  'llm_enabled',
  'llm_token_cap',
  'bitbucket_base_url',
  'a2a_endpoint_url',
  'a2a_allowed_hosts',
]);

const SECRET_KEY_PATTERN = /token|secret|password|credential|api[_-]?key/i;

export function getWorkspaceConfig(repos?: Repositories): WorkspaceConfig {
  if (!repos) return { ...DEFAULT_WORKSPACE_CONFIG, a2a_allowed_hosts: [] };
  const row = repos.getWorkspaceConfigRow();
  if (!row) return { ...DEFAULT_WORKSPACE_CONFIG, a2a_allowed_hosts: [] };
  let hosts: string[] = [];
  try {
    const parsed = JSON.parse(String(row.a2a_allowed_hosts_json ?? '[]'));
    if (Array.isArray(parsed)) hosts = parsed.filter((h): h is string => typeof h === 'string');
  } catch {
    hosts = [];
  }
  return {
    llm_enabled: Number(row.llm_enabled) === 1,
    llm_token_cap: Number(row.llm_token_cap),
    bitbucket_base_url: String(row.bitbucket_base_url),
    a2a_endpoint_url: String(row.a2a_endpoint_url ?? ''),
    a2a_allowed_hosts: hosts,
  };
}

export function validateWorkspacePatch(patch: unknown): Partial<WorkspaceConfig> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'Workspace config patch must be an object.');
  }
  const record = patch as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (ALLOWED_UPDATE_KEYS.has(key)) continue;
    if (SECRET_KEY_PATTERN.test(key)) {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, `Secret-like configuration key is not allowed: ${key}`);
    }
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, `Unknown configuration key: ${key}`);
  }
  const out: Partial<WorkspaceConfig> = {};
  if ('llm_enabled' in record) {
    if (typeof record.llm_enabled !== 'boolean') {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'llm_enabled must be a boolean.');
    }
    out.llm_enabled = record.llm_enabled;
  }
  if ('llm_token_cap' in record) {
    const cap = record.llm_token_cap;
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > 4096) {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'llm_token_cap must be an integer between 1 and 4096.');
    }
    out.llm_token_cap = cap;
  }
  if ('bitbucket_base_url' in record) {
    const value = record.bitbucket_base_url;
    if (typeof value !== 'string' || !isValidHttpUrl(value)) {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'bitbucket_base_url must be an http(s) URL.');
    }
    out.bitbucket_base_url = value;
  }
  if ('a2a_endpoint_url' in record) {
    const value = record.a2a_endpoint_url;
    if (typeof value !== 'string' || (value !== '' && !isValidHttpsUrl(value))) {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'a2a_endpoint_url must be empty or an https URL.');
    }
    out.a2a_endpoint_url = value;
  }
  if ('a2a_allowed_hosts' in record) {
    const value = record.a2a_allowed_hosts;
    if (!Array.isArray(value) || value.some((h) => typeof h !== 'string' || !isValidHostname(h))) {
      throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'a2a_allowed_hosts must be an array of hostnames.');
    }
    out.a2a_allowed_hosts = [...new Set(value as string[])];
  }
  return out;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function isValidHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isValidHostname(value: string): boolean {
  return /^[A-Za-z0-9.-]+$/.test(value) && value.length > 0 && value.length <= 253;
}

export function updateWorkspaceConfig(
  repos: Repositories,
  patch: unknown,
  actor: AuthContext,
  now: string = nowIso(),
): WorkspaceConfig {
  if (actor.kind !== 'user' || !actor.accountId) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'A signed-in user is required to update workspace configuration.');
  }
  const validated = validateWorkspacePatch(patch);
  const current = getWorkspaceConfig(repos);
  const next: WorkspaceConfig = { ...current, ...validated };
  repos.upsertWorkspaceConfig(next, actor.accountId, now);
  return next;
}
