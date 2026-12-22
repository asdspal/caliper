export type PathNormalization =
  | { ok: true; path: string }
  | { ok: false; reason: string };

export function normalizeRepoPath(input: unknown): PathNormalization {
  if (typeof input !== 'string') return { ok: false, reason: 'path must be a string' };
  if (input.includes('\u0000')) return { ok: false, reason: 'NUL byte is not allowed' };
  const slashed = input.replace(/\\/g, '/');
  if (slashed.startsWith('/')) return { ok: false, reason: 'absolute path is not allowed' };
  if (/^[A-Za-z]:/.test(slashed)) return { ok: false, reason: 'drive-prefixed path is not allowed' };
  const segments = slashed.split('/');
  if (segments.some((segment) => segment === '..')) {
    return { ok: false, reason: 'parent traversal segment is not allowed' };
  }
  const collapsed = segments.filter((segment) => segment !== '' && segment !== '.');
  if (collapsed.length === 0) return { ok: false, reason: 'path is empty' };
  return { ok: true, path: collapsed.join('/') };
}

export function pathMatchesBoundary(path: string, boundary: string): boolean {
  const normalizedBoundary = normalizeRepoPath(boundary);
  if (!normalizedBoundary.ok) return false;
  if (path === normalizedBoundary.path) return true;
  return path.startsWith(`${normalizedBoundary.path}/`);
}

export function isTestPathLike(path: string): boolean {
  return /(^|\/)(test|tests|__tests__)\//i.test(path) || /\.(test|spec)\.[a-z0-9]+$/i.test(path);
}
