import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';

export function identity(root, name) {
  const dir = join(root, name);
  return { ca: join(dir, 'ca.pem'), cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') };
}

// Short-lived, isolated test identities. Never mount the signing key into a container.
export function certificates(root, names = ['primary', 'worker']) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'pipe' });
  // Use named curves and an explicit digest across OpenSSL and macOS LibreSSL.
  const key = file => {
    const { privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    writeFileSync(file, privateKey, { mode: 0o600 });
  };
  key(join(root, 'ca.key'));
  openssl('req', '-sha256', '-new', '-x509', '-key', 'ca.key', '-days', '1', '-subj', '/CN=Temporary SQL CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', 'ca.pem');
  for (const [index, name] of names.entries()) {
    mkdirSync(join(root, name), { mode: 0o700 });
    const tls = identity(root, name);
    copyFileSync(join(root, 'ca.pem'), tls.ca);
    key(tls.key);
    const primary = name === 'primary';
    const host = primary ? 'sqld' : name;
    openssl('req', '-sha256', '-new', '-key', tls.key, '-subj', '/CN=' + host, '-out', name + '.csr');
    writeFileSync(join(root, name + '.ext'), [
      'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=' + (primary ? 'serverAuth' : 'clientAuth'), 'subjectAltName=DNS:' + host,
    ].join('\n'));
    openssl('x509', '-sha256', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
      '-set_serial', String(index + 1), '-days', '1', '-extfile', name + '.ext', '-out', tls.cert);
  }
}
