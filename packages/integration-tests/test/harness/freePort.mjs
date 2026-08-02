import net from 'node:net';

// Dynamic port for spawned servers (workerd, static provider): bind 0 → take what the OS gave.
// Lets integration tests run CONCURRENTLY (fixed ports collided; a tiny reuse window between
// close() and the real bind is acceptable for a test rig).
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
