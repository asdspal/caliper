import type { DependencyGraph, OrgContextBundle, ShardSnapshot } from '../shared/types.ts';
import { ShardBuildState } from '../shared/enums.ts';
import { canonicalJson, sha256Hex, stableId } from '../shared/canonical.ts';
import { normalizeRepoPath, pathMatchesBoundary } from '../shared/paths.ts';
import { compareUtf8, computeCompressionMetrics, estimateTokens } from './compressionMetrics.ts';

export interface SliceOptions {
  now?: string;
  dataMode?: 'LIVE' | 'FIXTURE';
}

export function sliceShard(
  graph: DependencyGraph,
  orgCtx: OrgContextBundle,
  budgetTokens: number,
  options: SliceOptions = {},
): ShardSnapshot {
  const forbiddenBoundaries = orgCtx.forbidden_team_paths
    .map((boundary) => normalizeRepoPath(boundary))
    .filter((result): result is { ok: true; path: string } => result.ok)
    .map((result) => result.path);

  const forbiddenFiles = graph.files
    .map((file) => file.path)
    .filter((path) => forbiddenBoundaries.some((boundary) => pathMatchesBoundary(path, boundary)))
    .sort(compareUtf8);
  const forbiddenSet = new Set(forbiddenFiles);

  const anchorSeeds: string[] = [];
  const resolvedAnchors: string[] = [];
  for (const anchor of [...new Set(graph.symbol_anchors)].sort(compareUtf8)) {
    const defining = (graph.symbols.get(anchor) ?? []).filter((path) => graph.fileMap.has(path)).sort(compareUtf8);
    if (defining.length > 0) resolvedAnchors.push(anchor);
    for (const path of defining) anchorSeeds.push(path);
  }

  const hintSeeds: string[] = [];
  for (const hint of [...new Set(graph.issue_component_path_hints)].sort(compareUtf8)) {
    const normalized = normalizeRepoPath(hint);
    if (!normalized.ok) continue;
    if (graph.fileMap.has(normalized.path)) {
      hintSeeds.push(normalized.path);
      continue;
    }
    const prefix = `${normalized.path}/`;
    for (const file of graph.files) {
      if (file.path.startsWith(prefix)) hintSeeds.push(file.path);
    }
  }
  for (const hint of [...new Set(graph.issue_path_hints)].sort(compareUtf8)) {
    const normalized = normalizeRepoPath(hint);
    if (normalized.ok && graph.fileMap.has(normalized.path)) hintSeeds.push(normalized.path);
  }

  const seeds: string[] = [];
  const seedSeen = new Set<string>();
  for (const path of [...anchorSeeds, ...hintSeeds]) {
    if (seedSeen.has(path)) continue;
    seedSeen.add(path);
    seeds.push(path);
  }

  let allowed: string[] = [];
  if (seeds.length > 0 && budgetTokens > 0) {
    const visited = new Set<string>();
    const queue: string[] = [...seeds];
    let remaining = budgetTokens;
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (visited.has(current)) continue;
      visited.add(current);
      const file = graph.fileMap.get(current);
      if (file && !forbiddenSet.has(current)) {
        const tokens = estimateTokens(file.content);
        if (tokens <= remaining) {
          allowed.push(current);
          remaining -= tokens;
        }
      }
      const neighbors = [...(graph.edges.get(current) ?? [])].sort(compareUtf8);
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor)) queue.push(neighbor);
      }
    }
    allowed = [...new Set(allowed)].sort(compareUtf8);
  }

  const metrics = computeCompressionMetrics(graph.files, allowed);
  const state: ShardBuildState =
    allowed.length === 0
      ? ShardBuildState.EMPTY
      : orgCtx.anchored
        ? ShardBuildState.COMPLETED
        : ShardBuildState.UNANCHORED;

  const issueKey = graph.issue_key ?? orgCtx.issue_key;
  const repoSlug = graph.repo_slug;
  const commitSha = graph.commit_sha ?? 'unknown';
  const symbolAnchors = resolvedAnchors.sort(compareUtf8);
  const adrConstraints = [...orgCtx.adr_constraints];

  const hashInput = {
    issue_key: issueKey,
    repo_slug: repoSlug,
    commit_sha: commitSha,
    state,
    allowed_files: allowed,
    forbidden_files: forbiddenFiles,
    symbol_anchors: symbolAnchors,
    adr_constraints: adrConstraints,
    repo_token_est: metrics.repo_token_est,
    shard_token_est: metrics.shard_token_est,
    reduction_pct: metrics.reduction_pct,
  };
  const shardHash = sha256Hex(canonicalJson(hashInput));
  const shardId = stableId('shard', issueKey, repoSlug, commitSha, shardHash);

  return {
    shard_id: shardId,
    issue_key: issueKey,
    repo_slug: repoSlug,
    commit_sha: commitSha,
    state,
    allowed_files: allowed,
    forbidden_files: forbiddenFiles,
    symbol_anchors: symbolAnchors,
    adr_constraints: adrConstraints,
    repo_token_est: metrics.repo_token_est,
    shard_token_est: metrics.shard_token_est,
    reduction_pct: metrics.reduction_pct,
    shard_hash: shardHash,
    created_at: options.now ?? new Date().toISOString(),
  };
}
