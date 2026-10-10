import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { clearSessionCookies, refreshSession, setSessionCookies } from '@/lib/auth/session';

export async function POST() {
  const refreshToken = (await cookies()).get('refreshToken')?.value;
  if (!refreshToken) {
    return NextResponse.json(
      { success: false, error: { code: 'REFRESH_TOKEN_REQUIRED', message: 'Refresh token required' } },
      { status: 401 }
    );
  }

  const refreshed = await refreshSession(refreshToken);

  if (refreshed === 'error') {
    return NextResponse.json(
      { success: false, error: { code: 'SERVER_ERROR', message: 'Refresh failed' } },
      { status: 500 }
    );
  }

  if (refreshed === 'invalid') {
    const response = NextResponse.json(
      { success: false, error: { code: 'INVALID_REFRESH_TOKEN', message: 'Invalid or expired refresh token' } },
      { status: 401 }
    );
    clearSessionCookies(response);
    return response;
  }

  const response = NextResponse.json({ success: true, data: refreshed });
  setSessionCookies(response, refreshed);
  return response;
}
