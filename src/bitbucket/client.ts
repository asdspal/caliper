import { CaliperError, ERROR_CODES } from '../shared/errors.ts';
import { CALIPER_CAPS } from '../config/workspaceConfig.ts';

export interface BitbucketResponse {
  ok: boolean;
  status: number;
  headers?: { get?(name: string): string | null };
  text(): Promise<string>;
  json?(): Promise<unknown>;
}

export type BitbucketFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<BitbucketResponse>;

export interface BitbucketClientOptions {
  baseUrl?: string;
  token?: string;
  fetchImpl?: BitbucketFetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface RepoTreeEntry {
  path: string;
  type: 'file' | 'directory';
  size?: number;
}

export type BitbucketResult<T> =
  | { ok: true; data: T; status: number }
  | { ok: false; code: string; status: number; message: string };

export class BitbucketClient {
  readonly baseUrl: string;
  readonly token: string | undefined;
  readonly fetchImpl: BitbucketFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;

  constructor(options: BitbucketClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://api.bitbucket.org/2.0').replace(/\/$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as BitbucketFetch | undefined);
    this.timeoutMs = options.timeoutMs ?? CALIPER_CAPS.bitbucket_timeout_ms;
    this.maxResponseBytes = options.maxResponseBytes ?? CALIPER_CAPS.repo_tree_response_bytes_max;
  }

  private async requestText(url: string): Promise<BitbucketResult<{ text: string; status: number }>> {
    if (!this.fetchImpl) {
      return { ok: false, code: 'BITBUCKET_UNAVAILABLE', status: 503, message: 'No fetch implementation available.' };
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let lastError: BitbucketResult<never> | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
        clearTimeout(timer);
        if (response.status >= 500 && attempt === 0) {
          lastError = { ok: false, code: 'BITBUCKET_ERROR', status: response.status, message: `Bitbucket HTTP ${response.status}` };
          continue;
        }
        if (!response.ok) {
          return {
            ok: false,
            code: response.status === 403 || response.status === 401 ? ERROR_CODES.AUTH_FORBIDDEN : 'BITBUCKET_ERROR',
            status: response.status,
            message: `Bitbucket returned HTTP ${response.status}.`,
          };
        }
        const text = await response.text();
        const bytes = Buffer.byteLength(text, 'utf8');
        const cap = url.includes('/diff') ? CALIPER_CAPS.pr_diff_bytes_max : this.maxResponseBytes;
        if (bytes > cap) {
          return {
            ok: false,
            code: ERROR_CODES.SIZE_LIMIT_EXCEEDED,
            status: 413,
            message: `Bitbucket response exceeded cap: ${bytes} > ${cap}`,
          };
        }
        return { ok: true, data: { text, status: response.status }, status: response.status };
      } catch (error) {
        clearTimeout(timer);
        const aborted = error instanceof Error && (error.name === 'AbortError' || /timeout|abort/i.test(error.message));
        if (aborted) {
          return { ok: false, code: ERROR_CODES.DEPENDENCY_TIMEOUT, status: 504, message: 'Bitbucket request timed out.' };
        }
        if (attempt === 0) {
          lastError = { ok: false, code: 'BITBUCKET_ERROR', status: 502, message: 'Bitbucket request failed.' };
          continue;
        }
        return lastError ?? { ok: false, code: 'BITBUCKET_ERROR', status: 502, message: 'Bitbucket request failed.' };
      }
    }
    return lastError ?? { ok: false, code: 'BITBUCKET_ERROR', status: 502, message: 'Bitbucket request failed.' };
  }

  async fetchTree(workspace: string, repoSlug: string, ref: string): Promise<BitbucketResult<RepoTreeEntry[]>> {
    const url = `${this.baseUrl}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/src/${encodeURIComponent(ref)}/?pagelen=100`;
    const result = await this.requestText(url);
    if (!result.ok) return result;
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.data.text);
    } catch {
      return { ok: false, code: 'BITBUCKET_MALFORMED_RESPONSE', status: 502, message: 'Bitbucket tree was not valid JSON.' };
    }
    const values = (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).values)
      ? (parsed as Record<string, unknown>).values
      : parsed) as unknown;
    if (!Array.isArray(values)) {
      return { ok: false, code: 'BITBUCKET_MALFORMED_RESPONSE', status: 502, message: 'Bitbucket tree shape was invalid.' };
    }
    if (values.length > CALIPER_CAPS.repo_tree_entries_max) {
      return {
        ok: false,
        code: ERROR_CODES.SIZE_LIMIT_EXCEEDED,
        status: 413,
        message: `Repository tree exceeded ${CALIPER_CAPS.repo_tree_entries_max} entries.`,
      };
    }
    const entries: RepoTreeEntry[] = [];
    for (const item of values) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const path = record.path;
      if (typeof path !== 'string') continue;
      entries.push({
        path,
        type: record.type === 'commit_file' || record.type === 'file' ? 'file' : 'directory',
        size: typeof record.size === 'number' ? record.size : undefined,
      });
    }
    return { ok: true, data: entries, status: result.status };
  }

  async fetchBlob(
    workspace: string,
    repoSlug: string,
    path: string,
    commitSha: string,
  ): Promise<BitbucketResult<{ content: string; bytes: number }>> {
    const url = `${this.baseUrl}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/src/${encodeURIComponent(commitSha)}/${path
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
    const result = await this.requestText(url);
    if (!result.ok) return result;
    const bytes = Buffer.byteLength(result.data.text, 'utf8');
    if (bytes > CALIPER_CAPS.repo_selected_blob_bytes_max) {
      return {
        ok: false,
        code: ERROR_CODES.SIZE_LIMIT_EXCEEDED,
        status: 413,
        message: `Selected blob exceeded cap: ${bytes}`,
      };
    }
    return { ok: true, data: { content: result.data.text, bytes }, status: result.status };
  }

  async fetchPullRequest(workspace: string, repoSlug: string, prId: string): Promise<BitbucketResult<Record<string, unknown>>> {
    const url = `${this.baseUrl}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/pullrequests/${encodeURIComponent(prId)}`;
    const result = await this.requestText(url);
    if (!result.ok) return result;
    try {
      const parsed = JSON.parse(result.data.text);
      if (!parsed || typeof parsed !== 'object') throw new Error('bad pr');
      return { ok: true, data: parsed as Record<string, unknown>, status: result.status };
    } catch {
      return { ok: false, code: 'BITBUCKET_MALFORMED_RESPONSE', status: 502, message: 'Bitbucket PR response was invalid.' };
    }
  }

  async fetchPullRequestDiff(workspace: string, repoSlug: string, prId: string): Promise<BitbucketResult<string>> {
    const url = `${this.baseUrl}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/pullrequests/${encodeURIComponent(prId)}/diff`;
    const result = await this.requestText(url);
    if (!result.ok) return result;
    return { ok: true, data: result.data.text, status: result.status };
  }
}

export function bitbucketError(result: Extract<BitbucketResult<unknown>, { ok: false }>): CaliperError {
  return new CaliperError(result.code, result.message, { status: result.status });
}
