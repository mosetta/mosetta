import { installedExecutor } from './native.mjs';
import { WorkerdLoader as Loader } from '@mosetta/isolate/loader';

const store = ['get', 'list', 'put', 'conditionalGet', 'delete'];
const http = ['fetch'];
const services = {
  SECRETS: ['get'],
  DATABASE: ['query', 'batch', 'migrate'],
  TELEMETRY: ['emit'],
  CALLER_OUTBOUND: http,
  PERSONAL_MEMORY: http,
  PLATFORM: http,
  CODE_IO: http,
};

function siteOf(name) {
  return /^(?:prj:([^:]+):|iso:([^|]+)\|)/.exec(name)?.slice(1).find(Boolean) ?? name;
}

function bindingMethods(key) {
  return /^(STORE|GRANT)_\d+$/.test(key) ? store : Object.hasOwn(services, key) ? services[key] : null;
}

// Site identity and permission names belong to the VPS port, not the pool.
export class WorkerdLoader extends Loader {
  constructor(options) {
    super({ maxRequestsPerProcess: 8192, ...options, siteOf, bindingMethods, flushBindings: ['TELEMETRY'] });
  }
}

export { createPublicFetch } from './publicFetch.mjs';

export function createMosettaLoader(options = {}) {
  return new WorkerdLoader({ ...options, ...installedExecutor() });
}
