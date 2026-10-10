import type { NextResponse } from 'next/server';

export const backendUrl = process.env.API_BASE_URL || 'http://localhost:3000/api/v1';

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  rememberMe?: boolean;
  refreshExpiresIn?: number;
}

/**
 * Stores the tokens as httpOnly cookies. With "remember me" they outlive the
 * browser for as long as the refresh token is valid; without it they are
 * session cookies and go when the browser closes. The access token cookie
 * lives as long as the refresh token: the middleware reads its expiry and
 * renews it, rather than relying on the cookie disappearing.
 */
export function setSessionCookies(response: NextResponse, tokens: SessionTokens) {
  const options = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    ...(tokens.rememberMe ? { maxAge: tokens.refreshExpiresIn ?? 2592000 } : {}),
  };
  response.cookies.set('token', tokens.accessToken, options);
  response.cookies.set('refreshToken', tokens.refreshToken, options);
}

export function clearSessionCookies(response: NextResponse) {
  response.cookies.delete('token');
  response.cookies.delete('refreshToken');
}

/** Whether a JWT is past (or within a minute of) its expiry. Not a signature check: the back-end does that. */
export function isExpired(token: string): boolean {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const { exp } = JSON.parse(atob(payload));
    return typeof exp !== 'number' || exp * 1000 < Date.now() + 60_000;
  } catch {
    return true;
  }
}

export type RefreshResult = SessionTokens | 'invalid' | 'error';

// Refresh tokens are single-use, and a page fires several requests at once.
// Share one refresh between them, and keep the answer briefly for stragglers
// still carrying the old cookie.
const refreshes = new Map<string, Promise<RefreshResult>>();

export function refreshSession(refreshToken: string): Promise<RefreshResult> {
  let pending = refreshes.get(refreshToken);
  if (!pending) {
    pending = requestRefresh(refreshToken);
    refreshes.set(refreshToken, pending);
    pending.finally(() => setTimeout(() => refreshes.delete(refreshToken), 30_000));
  }
  return pending;
}

async function requestRefresh(refreshToken: string): Promise<RefreshResult> {
  try {
    const response = await fetch(`${backendUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
      cache: 'no-store',
    });
    if (response.ok) {
      return (await response.json()).data as SessionTokens;
    }
    return response.status === 401 || response.status === 400 ? 'invalid' : 'error';
  } catch (error) {
    console.error('Refresh token error:', error);
    return 'error';
  }
}
