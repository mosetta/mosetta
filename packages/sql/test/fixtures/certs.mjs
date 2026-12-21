import { execFileSync } from 'node:child_process';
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
  const key = file => openssl('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', file);
  key('ca.key');
  openssl('req', '-new', '-x509', '-key', 'ca.key', '-days', '1', '-subj', '/CN=Temporary SQL CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', 'ca.pem');
  for (const [index, name] of names.entries()) {
    mkdirSync(join(root, name), { mode: 0o700 });
    const tls = identity(root, name);
    copyFileSync(join(root, 'ca.pem'), tls.ca);
    key(tls.key);
    const primary = name === 'primary';
    const host = primary ? 'sqld' : name;
    openssl('req', '-new', '-key', tls.key, '-subj', '/CN=' + host, '-out', name + '.csr');
    writeFileSync(join(root, name + '.ext'), [
      'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=' + (primary ? 'serverAuth' : 'clientAuth'), 'subjectAltName=DNS:' + host,
    ].join('\n'));
    openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
      '-set_serial', String(index + 1), '-days', '1', '-extfile', name + '.ext', '-out', tls.cert);
  }
}
