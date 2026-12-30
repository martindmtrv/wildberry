import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'child_process';
import path from 'path';

const CONFIG_PATH = path.resolve('src/config.ts');

/**
 * Imports src/config in a fresh process under the given environment, so the
 * startup validation can be observed. A null value removes the variable;
 * anything else is set as a string. Returns { ok, error?, config? } from the
 * child's own report.
 */
function importConfigWith(overrides: Record<string, string | null>) {
  const script = `
    process.env.NODE_ENV = 'test';
    for (const [key, value] of Object.entries(${JSON.stringify(overrides)})) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
    import(${JSON.stringify(`file://${CONFIG_PATH}`)})
      .then((m) => console.log(JSON.stringify({
        ok: true,
        config: {
          pushAuthEmail: m.googleConfig.pushAuthEmail ?? null,
          pushTokenAudience: m.googleConfig.pushTokenAudience ?? null,
          reconcileIntervalMs: m.googleReconcileIntervalMs ?? null,
        },
      })))
      .catch((e) => console.log(JSON.stringify({ ok: false, error: String(e && e.message) })));
  `;
  const result = spawnSync('bun', ['-e', script], { encoding: 'utf8' });
  const line = result.stdout.trim().split('\n').pop() ?? '';
  if (!line) throw new Error(`config import produced no report: ${result.stderr}`);
  return JSON.parse(line) as { ok: boolean; error?: string; config?: any };
}

const SA_JSON = JSON.stringify({ client_email: 'pusher@example.iam.gserviceaccount.com', private_key: 'secret' });
const PUSH_EMAIL_VALUE = 'pusher@example.iam.gserviceaccount.com';
const AUD = 'https://api.example.test/api/v1/webhooks/google';

describe('Google configuration at startup', () => {
  it('stays dormant without a service account, needing no push config', () => {
    const result = importConfigWith({
      GOOGLE_SERVICE_ACCOUNT_JSON: null,
      GOOGLE_PUSH_AUTH_EMAIL: null,
      GOOGLE_PUSH_TOKEN_AUDIENCE: null,
    });
    expect(result.ok).toBe(true);
  });

  it.each([['', null], ['  ', null], ['60000', 60000]])('reads a reconcile interval of "%s" as %p', (value, expected) => {
    const result = importConfigWith({ GOOGLE_SERVICE_ACCOUNT_JSON: null, GOOGLE_RECONCILE_INTERVAL_MS: value });
    expect(result.ok).toBe(true);
    expect(result.config.reconcileIntervalMs).toBe(expected);
  });

  it.each(['0', '-5', 'soon'])('still refuses a reconcile interval of "%s"', (value) => {
    expect(importConfigWith({ GOOGLE_SERVICE_ACCOUNT_JSON: null, GOOGLE_RECONCILE_INTERVAL_MS: value }).ok).toBe(false);
  });

  it.each([['', true], ['eur', true], ['euros', false]])('takes a reporting currency of "%s": %p', (value, ok) => {
    expect(importConfigWith({ GOOGLE_SERVICE_ACCOUNT_JSON: null, REPORTING_CURRENCY: value }).ok).toBe(ok);
  });

  it('fails when the service account value is not readable and not JSON', () => {
    const result = importConfigWith({
      GOOGLE_SERVICE_ACCOUNT_JSON: '/definitely/no/such/service-account.json',
      GOOGLE_PUSH_AUTH_EMAIL: PUSH_EMAIL_VALUE,
      GOOGLE_PUSH_TOKEN_AUDIENCE: AUD,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/GOOGLE_SERVICE_ACCOUNT_JSON is set but could not be read/);
  });

  it('fails when the service account value is not valid JSON', () => {
    const result = importConfigWith({
      // Starts with '{' so it takes the inline-JSON path, but is not JSON
      GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":',
      GOOGLE_PUSH_AUTH_EMAIL: PUSH_EMAIL_VALUE,
      GOOGLE_PUSH_TOKEN_AUDIENCE: AUD,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not valid JSON/);
  });

  it('fails when the service account JSON has no client_email', () => {
    const result = importConfigWith({
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ private_key: 'secret' }),
      GOOGLE_PUSH_AUTH_EMAIL: PUSH_EMAIL_VALUE,
      GOOGLE_PUSH_TOKEN_AUDIENCE: AUD,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/missing client_email/);
  });

  it('fails when the service account JSON has no private_key', () => {
    const result = importConfigWith({
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'a@b.iam.gserviceaccount.com' }),
      GOOGLE_PUSH_AUTH_EMAIL: PUSH_EMAIL_VALUE,
      GOOGLE_PUSH_TOKEN_AUDIENCE: AUD,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/missing private_key/);
  });

  it('names every missing push variable when Google is on', () => {
    const result = importConfigWith({
      GOOGLE_SERVICE_ACCOUNT_JSON: SA_JSON,
      GOOGLE_PUSH_AUTH_EMAIL: null,
      GOOGLE_PUSH_TOKEN_AUDIENCE: null,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/GOOGLE_PUSH_AUTH_EMAIL/);
    expect(result.error).toMatch(/GOOGLE_PUSH_TOKEN_AUDIENCE/);
  });

  it('names only the one missing push variable', () => {
    const result = importConfigWith({
      GOOGLE_SERVICE_ACCOUNT_JSON: SA_JSON,
      GOOGLE_PUSH_AUTH_EMAIL: null,
      GOOGLE_PUSH_TOKEN_AUDIENCE: AUD,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/needs GOOGLE_PUSH_AUTH_EMAIL/);
    expect(result.error).not.toMatch(/GOOGLE_PUSH_TOKEN_AUDIENCE:/);
  });

  it('exposes the push identity and audience once fully configured', () => {
    const result = importConfigWith({
      GOOGLE_SERVICE_ACCOUNT_JSON: SA_JSON,
      GOOGLE_PUSH_AUTH_EMAIL: PUSH_EMAIL_VALUE,
      GOOGLE_PUSH_TOKEN_AUDIENCE: AUD,
    });
    expect(result.ok).toBe(true);
    expect(result.config.pushAuthEmail).toBe(PUSH_EMAIL_VALUE);
    expect(result.config.pushTokenAudience).toBe(AUD);
  });
});