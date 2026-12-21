// Only the two stage origins have an account pool. Never accept a caller-supplied URL.
const authOrigins = {
  'stage-cf': 'https://auth.mosetta.dev',
  'stage-vps': 'https://auth.mosetta.link',
};

export class StagePoolError extends Error {}

export function poolEnabled(value) {
  if (value === '1') return true;
  if (!value || value === '0') return false;
  throw new StagePoolError('Expected MOSETTA_E2E_POOL to be 0 or 1');
}

export function stagePool(target, secret, request = fetch) {
  if (!Object.hasOwn(authOrigins, target)) throw new StagePoolError('Expected stage-cf or stage-vps for the account pool');
  if (!secret?.trim()) throw new StagePoolError('The stage account pool requires E2E_SIGN_IN_SECRET');

  async function post(action, body) {
    // Errors from the transport or response body can contain credentials.
    const response = await request(`${authOrigins[target]}/e2e/pool/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!response) throw new StagePoolError(`Stage pool ${action} request failed`);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (action === 'acquire' && response.status === 409) throw new StagePoolError('No stage account pair available (HTTP 409)');
      throw new StagePoolError(`Stage pool ${action} failed (HTTP ${response.status})`);
    }
    return response.json().catch(() => null);
  }

  return {
    async acquire() {
      const pair = await post('acquire', {});
      if (typeof pair?.lease !== 'string' || !/^[a-f0-9]{64}$/.test(pair.lease)
          || !Number.isSafeInteger(pair.expiresAt) || pair.expiresAt <= Date.now()) {
        throw new StagePoolError('Invalid stage account lease');
      }
      return pair.lease;
    },
    async release(lease) {
      const result = await post('release', { lease });
      if (result?.ok !== true) throw new StagePoolError('Stage account release was not confirmed');
    },
    async rotate() {
      const summary = await post('rotate', {});
      const counts = {};
      for (const key of ['available', 'active', 'created', 'removed']) {
        if (!Number.isSafeInteger(summary?.[key]) || summary[key] < 0) throw new StagePoolError('Invalid stage pool counts');
        counts[key] = summary[key];
      }
      return counts;
    },
  };
}
