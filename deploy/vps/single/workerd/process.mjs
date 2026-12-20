import http from 'node:http';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Broker } from './broker.mjs';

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
  broker = new Broker();
  agent = new http.Agent({ keepAlive: true, maxFreeSockets: 8 });
  log = '';
  dead = false;
  constructor(options) {
    this.options = options;
  }
  async open() {
    this.dir = await fs.mkdtemp('/tmp/mos-wd-');
    await this.broker.open(this.dir + '/b');
    for (const name of ['main.mjs', 'wire.mjs'])
      await fs.copyFile(new URL('./' + name, import.meta.url), this.dir + '/' + name);
    await fs.writeFile(this.dir + '/config.capnp', config(this.dir, this.options.memoryMb));
    const cp = (this.child = spawn(
      this.options.binary,
      ['serve', '--experimental', '--control-fd', '3', 'config.capnp'],
      {
        cwd: this.dir,
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
        env: {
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
      cp.once('error', end);
    });
    cp.stderr.setEncoding('utf8');
    cp.stderr.on('data', (s) => {
      this.log = (this.log + s).slice(-4096);
      if (this.options.debug) process.stderr.write(s);
    });
    const timer = setTimeout(() => cp.kill('SIGKILL'), 15000);
    try {
      for await (const line of readline.createInterface({ input: cp.stdio[3] })) {
        if (JSON.parse(line).event === 'listen') return;
      }
      throw Error('workerd did not start: ' + this.log.slice(-800));
    } finally {
      clearTimeout(timer);
    }
  }
  async close() {
    if (this.closed) return this.closed;
    this.closed = (async () => {
      this.agent.destroy();
      if (this.child && this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
      await this.exit;
      await this.broker.close();
      if (this.dir) await fs.rm(this.dir, { recursive: true, force: true });
    })();
    return this.closed;
  }
  async request(ticket, req, signal) {
    const send = http.request({
      socketPath: this.dir + '/w',
      agent: this.agent,
      method: 'POST',
      path: '/invoke/' + ticket,
      signal,
    });
    const response = once(send, 'response');
    if (req.body) pipeline(Readable.fromWeb(req.body), send, { signal }).catch((e) => send.destroy(e));
    else send.end();
    const [incoming] = await response;
    const outcome = incoming.headers['x-mosetta-runner-outcome'];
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
