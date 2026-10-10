// Loaded by `bun test` before any test file (bunfig.toml), so the
// environment is set before src/config.ts is first imported.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeChain } from './helpers/appleChain';

export const TEST_BUNDLE_ID = 'com.example.app';

// Trust only a throwaway root, and skip OCSP: the test chain has no responder
const trusted = makeChain('trusted');
const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-roots-'));
fs.writeFileSync(path.join(rootDir, 'root.cer'), Buffer.from(trusted.x5c[2], 'base64'));

process.env.NODE_ENV = 'test';
process.env.TEST_TRUSTED_CHAIN_DIR = trusted.dir;
process.env.APPLE_ROOT_CA_DIR = rootDir;
process.env.APPLE_ONLINE_CHECKS = 'false';
process.env.APPLE_BUNDLE_ID = TEST_BUNDLE_ID;
delete process.env.APPLE_ENVIRONMENT;
delete process.env.APPLE_APP_APPLE_ID;
delete process.env.PGLITE_DATA_DIR;
