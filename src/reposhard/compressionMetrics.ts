import type { RepoFile } from '../shared/types.ts';
import { normalizeRepoPath } from '../shared/paths.ts';

export const SUPPORTED_SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.py'] as const;

export function isSupportedSourcePath(path: string): boolean {
  return SUPPORTED_SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
}

export function estimateTokens(content: string): number {
  const bytes = Buffer.byteLength(content, 'utf8');
  return Math.ceil(bytes / 4);
}

export function roundHalfUpOneDecimal(value: number): number {
  return Math.floor(value * 10 + 0.5 + 1e-9) / 10;
}

export interface CompressionMetrics {
  repo_token_est: number;
  shard_token_est: number;
  reduction_pct: number;
  selected_count: number;
  repo_file_count: number;
}

export function computeCompressionMetrics(repoFiles: RepoFile[], selectedPaths: readonly string[]): CompressionMetrics {
  const supported = repoFiles.filter((file) => {
    const normalized = normalizeRepoPath(file.path);
    return normalized.ok && isSupportedSourcePath(normalized.path);
  });
  let repoTotal = 0;
  const tokensByPath = new Map<string, number>();
  for (const file of supported) {
    const normalized = normalizeRepoPath(file.path);
    if (!normalized.ok) continue;
    const tokens = estimateTokens(file.content);
    tokensByPath.set(normalized.path, tokens);
    repoTotal += tokens;
  }
  const uniqueSelected = [...new Set(selectedPaths)].sort(compareUtf8);
  let shardTotal = 0;
  let selectedCount = 0;
  for (const path of uniqueSelected) {
    const tokens = tokensByPath.get(path);
    if (tokens === undefined) continue;
    shardTotal += tokens;
    selectedCount += 1;
  }
  const reductionPct =
    repoTotal === 0 ? 0.0 : roundHalfUpOneDecimal((100 * (repoTotal - shardTotal)) / repoTotal);
  return {
    repo_token_est: repoTotal,
    shard_token_est: shardTotal,
    reduction_pct: reductionPct,
    selected_count: selectedCount,
    repo_file_count: supported.length,
  };
}

export function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
