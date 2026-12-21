import { createLoader, WorkerdLoader as Loader } from '@mosetta/isolate/loader';
export { resolveEngine } from '@mosetta/isolate/loader';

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

// Keep site identity and the binding allowlist identical across engines.
function hostOptions(options) {
  return { maxRequestsPerProcess: 8192, ...options, siteOf, bindingMethods, flushBindings: ['TELEMETRY'] };
}

export class WorkerdLoader extends Loader {
  constructor(options) {
    super(hostOptions(options));
  }
}

export { createPublicFetch } from './publicFetch.mjs';

export function createMosettaLoader(options = {}) {
  return createLoader(hostOptions(options));
}
