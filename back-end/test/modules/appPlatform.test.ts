import { beforeAll, describe, expect, it } from 'bun:test';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../../src/app';
import { tokenInfo } from '../../src/config';
import { query } from '../../src/database';
import { initializeDatabase } from '../../src/database/init';

describe('Creating an app', () => {
  let token: string;

  beforeAll(async () => {
    await initializeDatabase();
    const user = (await query(
      `INSERT INTO users (username, password_hash, role) VALUES ('platform-admin', 'unused', 'admin') RETURNING *`
    )).rows[0];
    token = jwt.sign({ id: user.id, username: user.username, role: user.role }, tokenInfo.issuer);
  });

  const create = (platform: unknown) =>
    request(app).post('/api/v1/apps').set('Authorization', `Bearer ${token}`)
      .send({ name: 'App', bundleId: `com.example.platform.${String(platform)}`, platform });

  it('takes a known platform', async () => {
    expect((await create('android')).status).toBe(201);
  });

  it.each(['iOS', 'windows', undefined])('refuses %p as a platform', async (platform) => {
    const response = await create(platform);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_PLATFORM');
  });
});
