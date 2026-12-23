import { describe, expect, it, vi } from 'vitest';
import { resolveVpsConfig } from '../src/vpsEnvConfig';
import { VpsPlatformAuthorities } from '../src/vpsPlatformAuthorities';
import type { IVpsPlatformAuthoritiesOptions } from '../src/vpsPlatformAuthorities';

const stores = (base: string) => JSON.stringify([{
  name: 'platform', store: 'private-code', intent: 'read', connector: { transport: 'web', url: base },
}]);

function setup() {
  const env = { ROOT_SOURCE_MODE: 'origin' };
  const providers = { platformProvidersRaw: stores('https://one.test/') };
  const db = { currentCabinetProjectIdSync: () => undefined, strongRegistryDb: {} };
  const identityConsumerEnv = {
    IDENTITY_AUTHORITY: () => Promise.reject(new Error('unexpected call')),
    IDENTITY_ISSUER: 'https://auth.test', IDENTITY_AUDIENCE: 'mosetta', IDENTITY_INTERNAL_SECRET: 'test',
  };
  const opts = { config: resolveVpsConfig(env), db, providers, identityConsumerEnv };
  const host = new VpsPlatformAuthorities(opts as unknown as IVpsPlatformAuthoritiesOptions);
  return { env, db, providers, host };
}

describe('VPS source rules', () => {
  it('shares immutable rules only inside one host and obtains current primary on each use', () => {
    const { host, db } = setup();
    const first = host.personalConfigOf();
    const again = host.personalConfigOf();
    expect(first.originRules?.length).toBe(3);
    expect(first.originRules).toBe(again.originRules);
    expect(first.originRules).not.toBe(setup().host.personalConfigOf().originRules);
    expect(Object.isFrozen(first.originRules)).toBe(true);
    expect(first.originRules?.every(Object.isFrozen)).toBe(true);
    expect(first.database).not.toBe(again.database);
    expect(host.contentSourcePolicyOf()).not.toBe(host.contentSourcePolicyOf());
    db.strongRegistryDb = {};
    expect(first.database()).toBe(db.strongRegistryDb);
  });

  it('rejects a broken replacement and recompiles on template or mode changes', () => {
    const { env, providers, host } = setup();
    expect(host.personalConfigOf().originRules?.[0].storePrefix).toBe('https://one.test/');
    providers.platformProvidersRaw = 'broken';
    expect(() => host.personalConfigOf()).toThrow();
    providers.platformProvidersRaw = stores('https://two.test/');
    expect(host.personalConfigOf().originRules?.[0].storePrefix).toBe('https://two.test/');
    env.ROOT_SOURCE_MODE = 'compiled';
    expect(host.personalConfigOf().originRules).toBeUndefined();
    env.ROOT_SOURCE_MODE = 'origin';
    expect(host.personalConfigOf().originRules?.[0].storePrefix).toBe('https://two.test/');
  });

  it('omits the unused source policy only on resource reads', () => {
    const { host, db } = setup();
    const policies = vi.spyOn(host, 'contentSourcePolicyOf');
    const platform = { storeTemplate: [] } as unknown as ReturnType<typeof host.platformConfigOf>;
    vi.spyOn(host, 'platformConfigOf').mockReturnValue(platform);
    expect(host.resourceReadConfigOf().database).toBe(db.strongRegistryDb);
    expect(policies).not.toHaveBeenCalled();
    expect(host.authorityCtx(platform).sourcePolicy).toBeDefined();
    expect(policies).toHaveBeenCalledOnce();
  });
});
