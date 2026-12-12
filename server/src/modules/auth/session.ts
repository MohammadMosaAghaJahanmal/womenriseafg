import { createHash, randomBytes } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { IdentitySession, IdentityStore } from '../../identity/store';
import { accountPermission } from '../../identity/roles';
import { ApiError } from '../../middleware/errors';
import { accountTransport } from './request';

const hour = 3600000;
const plainHttpCookie = 'womenriseafg_http_session';

export function sessionCookie(request: Request, production: boolean) {
  const secure = production && accountTransport(request) !== 'http';
  const name = secure ? '__Host-womenriseafg_session' : production ? plainHttpCookie : 'womenriseafg_session';
  return { name, options: { httpOnly: true, secure, sameSite: 'strict' as const, path: '/' } };
}

function hashSessionToken(token: string, cookieName: string) {
  // An HTTP session token cannot become an HTTPS session by changing its cookie name.
  return createHash('sha256').update(cookieName === plainHttpCookie ? 'http:' + token : token).digest('hex');
}

export function newSession(administrator: boolean, cookieName: string) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + hour * (administrator ? 2 : 8));
  return { token, tokenHash: hashSessionToken(token, cookieName), expiresAt };
}

export function requestTokenHash(request: Request, cookieName: string) {
  const matches = (request.get('Cookie') ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(cookieName + '='));
  if (matches.length !== 1) return undefined;
  const token = matches[0]!.slice(cookieName.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? hashSessionToken(token, cookieName) : undefined;
}

export function loadIdentity(store: IdentityStore, production: boolean): RequestHandler {
  return async (request, response, next) => {
    const tokenHash = requestTokenHash(request, sessionCookie(request, production).name);
    const account = tokenHash ? await store.findSession(tokenHash) : null;
    response.locals.identity = account;
    next();
  };
}

export function sessionPermissions(permissions: string[], adminScope: boolean) {
  return adminScope ? permissions : permissions.filter(permission => permission === accountPermission);
}

export function requirePermission(permission: string): RequestHandler {
  return (_request, response, next) => {
    const account: IdentitySession | null | undefined = response.locals.identity;
    if (!account) return next(new ApiError(401, 'AUTH_REQUIRED', 'Sign in to continue.'));
    if (!sessionPermissions(account.permissions, account.adminScope).includes(permission)) {
      return next(new ApiError(403, 'FORBIDDEN', 'Access denied.'));
    }
    next();
  };
}
