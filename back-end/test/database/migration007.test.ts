import fs from 'fs';
import path from 'path';
import { afterAll, describe, expect, it } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';

const DIR = path.resolve('src/database/migrations');

describe('Migration 007', () => {
  const db = new PGlite();
  afterAll(() => db.close());

  it("makes an app that has Apple's notifications the iOS one", async () => {
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
    const at007 = files.indexOf('007_google_notifications.sql');
    for (const file of files.slice(0, at007)) await db.exec(fs.readFileSync(path.join(DIR, file), 'utf8'));

    await db.exec(`
      INSERT INTO apps (name, bundle_id, platform) VALUES
        ('a', 'com.web', 'web'), ('b', 'com.cased', 'Android'), ('c', 'com.other', 'web'), ('d', 'com.ios', 'ios');
      INSERT INTO apple_notifications (notification_uuid, notification_type, bundle_id, payload)
        VALUES ('1', 'SUBSCRIBED', 'com.web', '{}'), ('2', 'TEST', NULL, '{}');
    `);
    await db.exec(fs.readFileSync(path.join(DIR, files[at007]), 'utf8'));

    const apps = (await db.query<any>('SELECT bundle_id, platform FROM apps ORDER BY name')).rows;
    expect(apps.map((a) => [a.bundle_id, a.platform])).toEqual([
      ['com.web', 'ios'], ['com.cased', 'android'], ['com.other', 'web'], ['com.ios', 'ios'],
    ]);
  });
});
