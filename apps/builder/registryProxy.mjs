// The job has a loopback interface and one read-only volume containing this registry socket.
// Only the trusted broker can open an external socket. Its destination is fixed by the image.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const SOCKET = '/run/mosetta-registry/registry.sock';
const REGISTRY = 'registry.npmjs.org';

function relay(first, second) {
  first.on('error', () => second.destroy());
  second.on('error', () => first.destroy());
  first.on('close', () => second.destroy());
  second.on('close', () => first.destroy());
  first.pipe(second).pipe(first);
}

export async function serveRegistry() {
  const proxy = http.createServer((_req, res) => res.writeHead(403).end());
  proxy.on('connect', (req, downstream, head) => {
    if (req.url !== REGISTRY + ':443') {
      downstream.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = net.connect(443, REGISTRY);
    upstream.setTimeout(60_000, () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
    upstream.once('connect', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      relay(downstream, upstream);
    });
  });
  fs.rmSync(SOCKET, { force: true });
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(SOCKET, resolve));
  fs.chmodSync(SOCKET, 0o666);
  return proxy;
}

export async function connectJobRegistry() {
  const proxy = net.createServer((socket) => relay(socket, net.connect(SOCKET)));
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = 'http://127.0.0.1:' + proxy.address().port;
  Object.assign(process.env, { HTTPS_PROXY: address, HTTP_PROXY: address, npm_config_https_proxy: address, npm_config_proxy: address, NO_PROXY: '' });
  return proxy;
}
