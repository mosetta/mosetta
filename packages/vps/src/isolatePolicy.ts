import { parseTileId } from '@mosetta/core/naming';

const TRUSTED_CODE_PUBLISH_TIMEOUT_MS = 300_000;
const TRUSTED_ASSISTANT_TIMEOUT_MS = 600_000;
const TRUSTED_CPU_HARD_LIMIT_MS = 30_000;
const TRUSTED_CODE_PUBLISH_ISOLATE_RE = /^(?:(?:iso:\|.+:)?sa:@mosetta\/api@[^/+:]+\/code\/server(?:\+|$)|(?:sys:|prj::sa:)@mosetta\/api@[^/+:]+:[A-Za-z0-9_-]+$)/;
const TRUSTED_ASSISTANT_ISOLATE_RE = /^(?:(?:iso:[^|]*\|.+:)?sa:@mosetta\/assistant@[^/+:]+\/assistant\/server(?:\+|$)|(?:sys:|prj:[^:]*:sa:)@mosetta\/assistant@[^/+:]+:[A-Za-z0-9_-]+$)/;

export interface IIsolateExecutionLimits {
  readonly workerTimeoutMs: number;
  readonly cpuTimeHardLimitMs?: number;
}

/** Trusted system code-publish and assistant isolates receive extended wall-clock and CPU budgets. */
export function isolateLimitsFor(name: string, defaultTimeoutMs: number): IIsolateExecutionLimits {
  if (TRUSTED_CODE_PUBLISH_ISOLATE_RE.test(name)) {
    return {
      workerTimeoutMs: Math.max(defaultTimeoutMs, TRUSTED_CODE_PUBLISH_TIMEOUT_MS),
      cpuTimeHardLimitMs: TRUSTED_CPU_HARD_LIMIT_MS,
    };
  }
  if (TRUSTED_ASSISTANT_ISOLATE_RE.test(name)) {
    return {
      workerTimeoutMs: Math.max(defaultTimeoutMs, TRUSTED_ASSISTANT_TIMEOUT_MS),
      cpuTimeHardLimitMs: TRUSTED_CPU_HARD_LIMIT_MS,
    };
  }
  return { workerTimeoutMs: defaultTimeoutMs };
}

/** Long-lived SSE turns of the trusted assistant run in a dedicated ephemeral isolate so each turn gets a clean budget. */
export function shouldIsolateStream(name: string, request: Request): boolean {
  if (!TRUSTED_ASSISTANT_ISOLATE_RE.test(name)) return false;
  return (request.headers.get('accept') ?? '').toLowerCase().includes('text/event-stream');
}

/** Match only published project keys. This grants neither a trusted profile
 * nor a shared identity. The loader keeps the entire key, including the project. */
export function isPublishedProjectWorker(site: string, name: string): boolean {
  const key = /^prj:([a-z0-9-]+):(sa|site):([^:]+):[A-Za-z0-9_-]{22}(\+rl:\+rc:[A-Za-z0-9_-]{16})?$/.exec(name);
  if (!key || key[1] !== site) return false;
  const [, , kind, target, learned] = key;
  if (kind === 'sa' && (learned || target.startsWith('@mosetta/'))) return false;
  const tile = parseTileId(kind === 'sa' ? `${target}/__palette__/distribution` : target);
  return Boolean(tile && tile.version !== 'live' && tile.facet === (kind === 'sa' ? 'distribution' : 'ssr'));
}
