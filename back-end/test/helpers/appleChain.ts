import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface Chain {
  dir: string;
  leafKey: string;
  x5c: string[];
}

const openssl = (cwd: string, ...args: string[]) =>
  execFileSync('openssl', args, { cwd, stdio: 'pipe' });

/**
 * Builds a root → intermediate → leaf chain shaped like Apple's: the
 * intermediate and leaf carry the Apple marker extensions the verifier
 * requires.
 */
export function makeChain(name: string): Chain {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wb-${name}-`));
  for (const key of ['root', 'inter', 'leaf']) {
    openssl(dir, 'ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${key}.key`);
  }
  fs.writeFileSync(
    path.join(dir, 'inter.ext'),
    'basicConstraints=critical,CA:TRUE\n1.2.840.113635.100.6.2.1=DER:0500\n'
  );
  fs.writeFileSync(path.join(dir, 'leaf.ext'), '1.2.840.113635.100.6.11.1=DER:0500\n');

  openssl(dir, 'req', '-x509', '-new', '-key', 'root.key', '-days', '3650',
    '-subj', `/CN=${name} Root`, '-addext', 'basicConstraints=critical,CA:TRUE', '-out', 'root.pem');
  openssl(dir, 'req', '-new', '-key', 'inter.key', '-subj', `/CN=${name} Intermediate`, '-out', 'inter.csr');
  openssl(dir, 'x509', '-req', '-in', 'inter.csr', '-CA', 'root.pem', '-CAkey', 'root.key',
    '-CAcreateserial', '-days', '3650', '-extfile', 'inter.ext', '-out', 'inter.pem');
  openssl(dir, 'req', '-new', '-key', 'leaf.key', '-subj', `/CN=${name} Leaf`, '-out', 'leaf.csr');
  openssl(dir, 'x509', '-req', '-in', 'leaf.csr', '-CA', 'inter.pem', '-CAkey', 'inter.key',
    '-CAcreateserial', '-days', '3650', '-extfile', 'leaf.ext', '-out', 'leaf.pem');

  return loadChain(dir);
}

export function loadChain(dir: string): Chain {
  const der = (cert: string) =>
    openssl(dir, 'x509', '-in', `${cert}.pem`, '-outform', 'der').toString('base64');
  return {
    dir,
    leafKey: fs.readFileSync(path.join(dir, 'leaf.key'), 'utf8'),
    x5c: [der('leaf'), der('inter'), der('root')],
  };
}
