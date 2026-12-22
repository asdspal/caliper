import type { AuthContext } from '../shared/types.ts';
import { CaliperError, ERROR_CODES } from '../shared/errors.ts';

export interface AuthGuardDeps {
  canViewIssue?: (accountId: string, issueKey: string) => boolean | Promise<boolean>;
  isSiteAdmin?: (accountId: string) => boolean | Promise<boolean>;
  isProjectAdmin?: (accountId: string, issueKey: string) => boolean | Promise<boolean>;
}

export interface UserPrincipal {
  accountId: string;
  cloudId?: string;
  isSiteAdmin?: boolean;
}

export function requireUserContext(ctx: AuthContext, action = 'perform this action'): UserPrincipal {
  if (!ctx || ctx.kind !== 'user' || typeof ctx.accountId !== 'string' || ctx.accountId.trim().length === 0) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, `A signed-in user with accountId is required to ${action}.`);
  }
  return { accountId: ctx.accountId, cloudId: ctx.cloudId, isSiteAdmin: ctx.isSiteAdmin };
}

export async function assertAsUserAccess(
  ctx: AuthContext,
  issueKey: string,
  deps: AuthGuardDeps = {},
): Promise<UserPrincipal> {
  const principal = requireUserContext(ctx, 'access issue data');
  if (typeof issueKey !== 'string' || issueKey.trim().length === 0) {
    throw new CaliperError(ERROR_CODES.INVALID_ARGUMENT, 'An issue key is required.');
  }
  if (deps.canViewIssue) {
    const allowed = await deps.canViewIssue(principal.accountId, issueKey);
    if (!allowed) {
      throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Caller cannot view this issue.');
    }
  }
  return principal;
}

export async function assertSiteAdmin(ctx: AuthContext, deps: AuthGuardDeps = {}): Promise<UserPrincipal> {
  const principal = requireUserContext(ctx, 'perform an administrative action');
  if (deps.isSiteAdmin) {
    const allowed = await deps.isSiteAdmin(principal.accountId);
    if (!allowed) {
      throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Site administrator permission is required.');
    }
    return principal;
  }
  if (principal.isSiteAdmin !== true) {
    throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Site administrator permission is required.');
  }
  return principal;
}

export async function assertProjectAdmin(
  ctx: AuthContext,
  issueKey: string,
  deps: AuthGuardDeps = {},
): Promise<UserPrincipal> {
  const principal = await assertAsUserAccess(ctx, issueKey, deps);
  if (deps.isProjectAdmin) {
    const allowed = await deps.isProjectAdmin(principal.accountId, issueKey);
    if (!allowed) {
      throw new CaliperError(ERROR_CODES.AUTH_FORBIDDEN, 'Project administrator permission is required.');
    }
  }
  return principal;
}
