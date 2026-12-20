import { WorkerdLoader as Loader } from '@mosetta/isolate/loader';

const names = {
  SECRETS: 'Secrets',
  DATABASE: 'Database',
  TELEMETRY: 'Telemetry',
  CALLER_OUTBOUND: 'Outbound',
  PERSONAL_MEMORY: 'Outbound',
  PLATFORM: 'Outbound',
  CODE_IO: 'Outbound',
};

function siteOf(name) {
  return /^(?:prj:([^:]+):|iso:([^|]+)\|)/.exec(name)?.slice(1).find(Boolean) ?? name;
}

function bindingType(key) {
  return /^(STORE|GRANT)_\d+$/.test(key) ? 'Store' : Object.hasOwn(names, key) ? names[key] : null;
}

// Site identity and permission names belong to the VPS port, not the pool.
export class WorkerdLoader extends Loader {
  constructor(options) {
    super({ ...options, siteOf, bindingType });
  }
}
