import type { DependencyGraph, RepoFile } from '../shared/types.ts';
import { normalizeRepoPath } from '../shared/paths.ts';
import { compareUtf8, isSupportedSourcePath } from './compressionMetrics.ts';

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.py'] as const;

export interface BuildGraphOptions {
  repo_slug?: string;
  issue_key?: string;
  commit_sha?: string;
  symbol_anchors?: string[];
  issue_component_path_hints?: string[];
  issue_path_hints?: string[];
  issue_metadata?: {
    summary?: string;
    description?: string;
    components?: string[];
  };
}

export function buildDependencyGraph(files: RepoFile[], options: BuildGraphOptions = {}): DependencyGraph {
  const normalizedFiles: RepoFile[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const normalized = normalizeRepoPath(file.path);
    if (!normalized.ok) continue;
    if (!isSupportedSourcePath(normalized.path)) continue;
    if (seen.has(normalized.path)) continue;
    seen.add(normalized.path);
    normalizedFiles.push({ path: normalized.path, content: file.content });
  }
  normalizedFiles.sort((a, b) => compareUtf8(a.path, b.path));

  const fileMap = new Map<string, RepoFile>();
  for (const file of normalizedFiles) fileMap.set(file.path, file);

  const edges = new Map<string, string[]>();
  const reverseEdges = new Map<string, string[]>();
  for (const file of normalizedFiles) edges.set(file.path, []);
  for (const file of normalizedFiles) {
    const isPython = file.path.endsWith('.py');
    const specs = isPython ? extractPythonImports(file.content) : extractJsImports(file.content);
    const neighbors = new Set<string>();
    for (const spec of specs) {
      const resolved = resolveImport(file.path, spec, fileMap, isPython);
      if (resolved && resolved !== file.path) neighbors.add(resolved);
    }
    const sorted = [...neighbors].sort(compareUtf8);
    edges.set(file.path, sorted);
    for (const neighbor of sorted) {
      const list = reverseEdges.get(neighbor) ?? [];
      list.push(file.path);
      reverseEdges.set(neighbor, list);
    }
  }
  for (const [key, list] of reverseEdges) {
    reverseEdges.set(key, [...new Set(list)].sort(compareUtf8));
  }

  const symbols = new Map<string, string[]>();
  for (const file of normalizedFiles) {
    const names = file.path.endsWith('.py') ? extractPythonSymbols(file.content) : extractJsSymbols(file.content);
    for (const name of names) {
      const list = symbols.get(name) ?? [];
      list.push(file.path);
      symbols.set(name, list);
    }
  }
  for (const [name, list] of symbols) {
    symbols.set(name, [...new Set(list)].sort(compareUtf8));
  }

  const metadata = options.issue_metadata ?? {};
  const text = `${metadata.summary ?? ''}\n${metadata.description ?? ''}`;
  const symbolAnchors = options.symbol_anchors ?? extractBacktickIdentifiers(text);
  const componentHints = options.issue_component_path_hints ?? deriveComponentHints(metadata.components ?? [], normalizedFiles);
  const pathHints = options.issue_path_hints ?? derivePathHints(text, fileMap);

  return {
    repo_slug: options.repo_slug ?? 'repository',
    issue_key: options.issue_key,
    commit_sha: options.commit_sha,
    files: normalizedFiles,
    fileMap,
    edges,
    reverseEdges,
    symbols,
    symbol_anchors: [...new Set(symbolAnchors)],
    issue_component_path_hints: [...new Set(componentHints)],
    issue_path_hints: [...new Set(pathHints)],
  };
}

function extractJsImports(content: string): string[] {
  const specs: string[] = [];
  const fromPattern = /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of content.matchAll(fromPattern)) specs.push(match[1]);
  const requirePattern = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of content.matchAll(requirePattern)) specs.push(match[1]);
  const dynamicPattern = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of content.matchAll(dynamicPattern)) specs.push(match[1]);
  return specs;
}

function extractPythonImports(content: string): string[] {
  const specs: string[] = [];
  const fromPattern = /^\s*from\s+([.\w]+)\s+import\s+/gm;
  for (const match of content.matchAll(fromPattern)) specs.push(match[1]);
  const importPattern = /^\s*import\s+([\w.,\s]+)/gm;
  for (const match of content.matchAll(importPattern)) {
    for (const part of match[1].split(',')) {
      const cleaned = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (cleaned) specs.push(cleaned);
    }
  }
  return specs;
}

function resolveImport(fromPath: string, specifier: string, fileMap: Map<string, RepoFile>, isPython: boolean): string | null {
  if (!isPython) {
    if (!specifier.startsWith('.')) return null;
    const base = normalizeJoin(dirname(fromPath), specifier);
    if (!base) return null;
    return resolveCandidate(base, fileMap);
  }
  const leadingDots = specifier.match(/^\.+/)?.[0] ?? '';
  let rest = specifier.slice(leadingDots.length);
  if (leadingDots) {
    let baseDir = dirname(fromPath);
    for (let i = 1; i < leadingDots.length; i += 1) baseDir = dirname(baseDir);
    const joined = normalizeJoin(baseDir, rest.replace(/\./g, '/'));
    if (!joined) return null;
    return resolveCandidate(joined, fileMap);
  }
  rest = rest.replace(/\./g, '/');
  const relative = normalizeJoin(dirname(fromPath), rest);
  if (relative) {
    const found = resolveCandidate(relative, fileMap);
    if (found) return found;
  }
  return resolveCandidate(rest, fileMap);
}

function resolveCandidate(base: string, fileMap: Map<string, RepoFile>): string | null {
  if (fileMap.has(base)) return base;
  for (const ext of RESOLVE_EXTENSIONS) {
    if (fileMap.has(`${base}${ext}`)) return `${base}${ext}`;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    if (fileMap.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  }
  return null;
}

function normalizeJoin(baseDir: string, relative: string): string | null {
  if (relative.includes('\u0000')) return null;
  const segments = (baseDir ? baseDir.split('/') : []).concat(relative.replace(/\\/g, '/').split('/'));
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.length > 0 ? out.join('/') : null;
}

function dirname(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function extractJsSymbols(content: string): string[] {
  const names: string[] = [];
  const pattern =
    /(?:^|\n)\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of content.matchAll(pattern)) names.push(match[1]);
  return names;
}

function extractPythonSymbols(content: string): string[] {
  const names: string[] = [];
  const pattern = /(?:^|\n)\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][\w]*)/g;
  for (const match of content.matchAll(pattern)) names.push(match[1]);
  return names;
}

export function extractBacktickIdentifiers(text: string): string[] {
  const names: string[] = [];
  const pattern = /`([A-Za-z_$][\w$]*)`/g;
  for (const match of text.matchAll(pattern)) names.push(match[1]);
  return names;
}

function deriveComponentHints(components: string[], files: RepoFile[]): string[] {
  const topLevelDirs = new Set<string>();
  for (const file of files) {
    const slash = file.path.indexOf('/');
    if (slash > 0) topLevelDirs.add(file.path.slice(0, slash));
  }
  const hints: string[] = [];
  for (const component of components) {
    const lower = component.toLowerCase();
    for (const dir of [...topLevelDirs].sort(compareUtf8Safe)) {
      if (dir.toLowerCase() === lower) hints.push(dir);
    }
  }
  return hints;
}

function derivePathHints(text: string, fileMap: Map<string, RepoFile>): string[] {
  const hints: string[] = [];
  const pattern = /[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+/g;
  for (const match of text.matchAll(pattern)) {
    const normalized = normalizeRepoPath(match[0]);
    if (normalized.ok && fileMap.has(normalized.path)) hints.push(normalized.path);
  }
  return hints;
}

function compareUtf8Safe(a: string, b: string): number {
  return compareUtf8(a, b);
}
