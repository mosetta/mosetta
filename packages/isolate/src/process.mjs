import http from 'node:http';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { rootCertificates } from 'node:tls';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { Broker } from './broker.mjs';
import { RpcRequest, collect } from './rpc.mjs';

const profile = channel('mosetta.isolate.transport');

function config(dir, memoryMb) {
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "host", worker = .host),
    (name = "broker", external = (address = "unix:${dir}/b", http = ()))
  ],
  sockets = [(name = "http", address = "unix:${dir}/w", http = (), service = "host")],
);
const host :Workerd.Worker = (
  modules = [(name = "main.mjs", esModule = embed "main.mjs"),(name = "wire.mjs", esModule = embed "wire.mjs")],
  compatibilityDate = "2026-09-01",
  compatibilityFlags = ["enable_request_signal"],
  bindings = [(name = "LOADER",workerLoader = (limits = (memoryMb = ${memoryMb}))), (name = "BROKER", service = "broker")]
);`;
}

export class RuntimeProcess {
  agent = new http.Agent({ keepAlive: true, maxFreeSockets: 8 });
  log = '';
  dead = false;
  constructor(options) {
    this.options = options;
    this.broker = new Broker(this.options.bindingMethods, this.options.flushBindings);
  }
  async open() {
    if (this.closed || this.dead) throw Error('Runtime process closed');
    try {
      await (this.starting ??= this.#start());
      if (this.closed || this.dead) throw Error('Runtime process closed during startup');
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async #start() {
    this.dir = await fs.mkdtemp('/tmp/mos-wd-');
    await this.broker.open(this.dir + '/b');
    for (const name of ['main.mjs', 'wire.mjs'])
      await fs.copyFile(new URL('./' + name, import.meta.url), this.dir + '/' + name);
    await fs.writeFile(this.dir + '/config.capnp', config(this.dir, this.options.memoryMb));
    if (this.closed) throw Error('Runtime process closed during startup');
    const { binary } = this.options;
    const args = ['serve', '--experimental', '--control-fd', '3', 'config.capnp'];
    // Fail closed on Linux. The shim installs the death signal, then execs workerd in place.
    const guarded = process.platform === 'linux';
    // Minimal Linux images may have no system roots. workerd initializes TLS
    // even for an isolate without network access. Keep the bundle private to
    // this child and preserve an existing system trust store.
    const tls = {};
    if (guarded && !['/etc/ssl/certs', '/etc/ssl/cert.pem', '/etc/pki/tls/certs', '/etc/pki/ca-trust'].some(existsSync)) {
      tls.SSL_CERT_FILE = this.dir + '/roots.pem';
      await fs.writeFile(tls.SSL_CERT_FILE, rootCertificates.join('\n') + '\n', { mode: 0o600 });
      if (this.closed) throw Error('Runtime process closed during startup');
    }
    const cp = (this.child = spawn(
      guarded ? binary + '.guard' : binary,
      guarded ? [String(process.pid), binary, ...args] : args,
      {
        cwd: this.dir,
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
        env: {
          ...tls,
          MOSETTA_CPU_MS: String(this.options.cpuMs),
          MOSETTA_STARTUP_CPU_MS: String(this.options.startupCpuMs),
          HOME: this.dir,
          TMPDIR: this.dir,
        },
      }
    ));
    this.exit = new Promise((resolve) => {
      const end = () => {
        this.dead = true;
        this.agent.destroy();
        resolve();
      };
      cp.once('exit', end);
      // Failed spawns emit error without exit. A failed signal to a live PID is not an exit.
      cp.once('error', () => {
        if (!cp.pid) end();
      });
    });
    await once(cp, 'spawn');
    cp.stderr.setEncoding('utf8');
    cp.stderr.on('data', (s) => {
      this.log = (this.log + s).slice(-4096);
      if (this.options.debug) process.stderr.write(s);
    });
    const control = readline.createInterface({ input: cp.stdio[3] });
    const onExit = () => control.close();
    cp.once('exit', onExit);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      control.close();
    }, 15000);
    try {
      for await (const line of control) {
        if (JSON.parse(line).event === 'listen') return;
      }
      const reason = timedOut ? 'timeout' : cp.signalCode ?? cp.exitCode ?? 'control pipe closed';
      throw Error(`workerd did not start (${reason}): ${this.log.slice(-800)}`);
    } finally {
      clearTimeout(timer);
      cp.off('exit', onExit);
      control.close();
    }
  }
  close() {
    return (this.closed ??= this.#close());
  }
  async #close() {
    this.agent.destroy();
    const cp = this.child;
    if (cp?.pid && cp.exitCode === null && cp.signalCode === null) cp.kill('SIGKILL');
    // A concurrent open may still be creating the broker or staging files.
    if (this.starting) await Promise.allSettled([this.starting]);
    await this.exit;
    try {
      await this.broker.close();
    } finally {
      if (this.dir) await fs.rm(this.dir, { recursive: true, force: true });
    }
  }
  async request(ticket, req, signal) {
    // Inline small envelopes on the private socket. Large metadata uses a
    // broker read so it cannot collide with the HTTP parser's header limit.
    const metadata = this.broker.invocations.get(ticket);
    // 9 KiB expands to 12 KiB as base64, leaving headroom for socket framing.
    const inline = typeof metadata === 'string' && Buffer.byteLength(metadata) <= 9216;
    const started = profile.hasSubscribers ? performance.now() : undefined;
    const send = http.request({
      socketPath: this.dir + '/w',
      agent: this.agent,
      method: 'POST',
      path: '/invoke/' + ticket,
      headers: inline ? { 'x-mosetta-runner-meta': Buffer.from(metadata).toString('base64') } : {},
      signal,
    });
    const response = once(send, 'response');
    if (req instanceof RpcRequest) send.end(req.body);
    else if (req.body) {
      // The worker may return headers before consuming the whole upload.
      // Keep late socket errors handled after once(response) has resolved.
      send.on('error', () => {});
      upload(req.body, send).catch((e) => send.destroy(e));
    } else send.end();
    const [incoming] = await response;
    if (started !== undefined) profile.publish({ kind: inline ? 'inline' : 'separate', ms: performance.now() - started });
    const outcome = incoming.headers['x-mosetta-runner-outcome'];
    if (req instanceof RpcRequest) {
      // Keep the slot, deadline and cancellation live through the last byte.
      const payload = await collect(incoming, req.limit, 'RPC response exceeds 1 MiB');
      return { outcome, status: incoming.statusCode, payload };
    }
    const headers = new Headers();
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      const name = incoming.rawHeaders[i];
      if (!['connection', 'keep-alive', 'transfer-encoding', 'x-mosetta-runner-outcome'].includes(name.toLowerCase()))
        headers.append(name, incoming.rawHeaders[i + 1]);
    }
    const empty = req.method === 'HEAD' || [204, 205, 304].includes(incoming.statusCode);
    if (empty) incoming.resume();
    return {
      outcome,
      status: incoming.statusCode,
      headers,
      body: empty ? null : Readable.toWeb(incoming, { strategy: { highWaterMark: 1 } }),
    };
  }
}

// Read one chunk at a time from the original Web stream. The request may
// close while waiting on the producer or while the socket is backpressured.
export async function upload(body, send) {
  const reader = body.getReader();
  let wake, cancelled = false;
  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    wake?.();
    reader.cancel().catch(() => {});
  };
  send.once('close', stop);
  try {
    while (!cancelled) {
      if (send.destroyed) return stop();
      const chunk = await reader.read();
      if (cancelled || send.destroyed) return stop();
      if (chunk.done) {
        send.end();
        return;
      }
      if (!send.write(chunk.value)) {
        if (cancelled || send.destroyed) return stop();
        await new Promise(resolve => {
          wake = resolve;
          send.once('drain', wake);
        });
        send.off('drain', wake);
        wake = undefined;
      }
    }
  } catch (error) {
    stop();
    throw error;
  } finally {
    send.off('close', stop);
    reader.releaseLock();
  }
}
