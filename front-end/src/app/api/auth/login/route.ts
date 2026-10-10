import { NextResponse } from 'next/server';
import { backendUrl, setSessionCookies } from '@/lib/auth/session';

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const response = await fetch(`${backendUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const data = await response.json();

    if (!response.ok) {
      return NextResponse.json(data, { status: response.status });
    }

    const responseCookies = NextResponse.json(data);
    setSessionCookies(responseCookies, data.data);

    return responseCookies;
  } catch (error) {
    console.error('Login proxy error:', error);
    return NextResponse.json(
      { success: false, error: { code: 'SERVER_ERROR', message: 'Login failed' } },
      { status: 500 }
    );
  }
}
