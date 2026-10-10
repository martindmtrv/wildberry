import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { clearSessionCookies, isExpired, refreshSession, setSessionCookies } from '@/lib/auth/session';

// Paths that don't require authentication
const publicPaths = ['/login', '/api/auth/login', '/api/auth/refresh'];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Check if the path is public
  if (publicPaths.some(path => pathname.startsWith(path))) {
    return NextResponse.next();
  }

  // Check for JWT token
  const token = request.cookies.get('token')?.value;
  if (token && !isExpired(token)) {
    return NextResponse.next();
  }

  // The access token has run out: get a new one with the refresh token
  const refreshToken = request.cookies.get('refreshToken')?.value;
  const refreshed = refreshToken ? await refreshSession(refreshToken) : 'invalid';

  if (typeof refreshed === 'object') {
    // This request should already see the new token, not just the next one
    request.cookies.set('token', refreshed.accessToken);
    request.cookies.set('refreshToken', refreshed.refreshToken);
    const headers = new Headers(request.headers);
    headers.set('cookie', request.cookies.toString());

    const response = NextResponse.next({ request: { headers } });
    setSessionCookies(response, refreshed);
    return response;
  }

  // Not signed in: API calls get a 401, pages go to the login screen
  const response = pathname.startsWith('/api/')
    ? NextResponse.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } },
        { status: 401 }
      )
    : NextResponse.redirect(new URL('/login', request.url));

  // Keep the cookies if the back-end merely couldn't be reached
  if (refreshed === 'invalid') {
    clearSessionCookies(response);
  }
  return response;
}

// Configure which paths should be protected
export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api/auth (auth API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - login (login page)
     * and the images in public/, which the login page itself shows
     */
    '/((?!api/auth|_next/static|_next/image|favicon.ico|login|.*\\.(?:jpg|jpeg|png|svg|gif|webp|ico)$).*)',
  ],
};
