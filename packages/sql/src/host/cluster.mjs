import { isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';

function port(value, ephemeral = false) {
  if (!Number.isInteger(value) || value < (ephemeral ? 0 : 1) || value > 65535) {
    throw new TypeError('Invalid SQL port');
  }
  return value;
}

function credentials(tls, primary) {
  const paths = {};
  const files = {};
  for (const field of ['ca', 'cert', 'key']) {
    if (typeof tls?.[field] !== 'string' || !tls[field]) throw new TypeError('SQL replication requires mutual TLS');
    paths[field] = resolve(tls[field]);
    files[field] = readFileSync(paths[field]);
  }
  if (!files.key.includes('-----BEGIN PRIVATE KEY-----')) throw new TypeError('Expected a PKCS#8 private key');
  createSecureContext(files);
  const cert = new X509Certificate(files.cert);
  if (primary && cert.checkHost('sqld', { subject: 'never', wildcards: false }) !== 'sqld') {
    throw new TypeError('SQL primary certificate requires DNS:sqld');
  }
  return paths;
}

export function clusterOptions({ listen, primaryPort, replication, compatibility, maxActiveNamespaces }) {
  if (typeof listen !== 'boolean' || !Number.isInteger(primaryPort) || primaryPort < 0 ||
      primaryPort > 65535 || (primaryPort && listen)) throw new TypeError('Invalid replication configuration');
  const native = {};
  if (replication !== undefined) {
    if (listen || primaryPort || !['primary', 'replica'].includes(replication?.role)) {
      throw new TypeError('Choose exactly one SQL replication mode');
    }
    const { host, role, tls } = replication;
    // The address is a socket endpoint, never a URL supplied by a guest.
    if (typeof host !== 'string' || !host || host.length > 253 ||
        !(isIP(host) || host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)))) {
      throw new TypeError('Expected a SQL hostname or IP address');
    }
    listen = role === 'primary';
    native.host = host;
    if (listen) native.port = port(replication.port, true);
    native.tls = credentials(tls, listen);
    if (!listen) primaryPort = port(replication.port);
  }
  if (compatibility !== undefined) {
    if (primaryPort) throw new TypeError('Only a primary can expose SQL maintenance endpoints');
    native.httpPort = port(compatibility?.httpPort);
    native.adminPort = port(compatibility?.adminPort);
    if (native.httpPort === native.adminPort) throw new TypeError('Use distinct SQL maintenance ports');
  }
  if (maxActiveNamespaces !== undefined) {
    if (!Number.isSafeInteger(maxActiveNamespaces) || maxActiveNamespaces < 1 || maxActiveNamespaces > 65535) {
      throw new TypeError('Invalid active namespace limit');
    }
    native.maxActiveNamespaces = maxActiveNamespaces;
  }
  return { listen, primaryPort, options: JSON.stringify(native) };
}
