import crypto from 'node:crypto';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { createRuntime } from '../runner/runtimeProcess';
import type {
  IRuntimeHostHandle,
  IRuntimeHostOptions,
  IRuntimeModuleDeployResult,
  IRuntimeModuleEntry,
} from '../types/runtimeTypes';
import { PlatformBundleBuilder } from './platformBundles';
import type { IPlatformBundleSet } from './platformBundles';

export interface INativePlatformOptions extends IRuntimeHostOptions {
  readonly e2eSignInSecret?: string;
  readonly e2eSignInAllowlist?: string;
  readonly bundles?: IPlatformBundleSet;
  readonly runtimeHandle?: IRuntimeHostHandle;
}

export interface INativePlatformDomains {
  readonly platformDomain: string;
  readonly projectsDomain: string;
  readonly platformHost: string;
  readonly authHost: string;
  readonly apiHost: string;
  readonly idpHost: string;
  readonly codeHost: string;
  readonly cdnHost: string;
}

export interface INativePlatformHandle extends AsyncDisposable {
  readonly runtime: IRuntimeHostHandle;
  readonly domains: INativePlatformDomains;
  readonly e2eSignInSecret: string;
  deployProject(options: {
    readonly projectId: string;
    readonly palette?: string;
    readonly entry?: string;
    readonly modules: Readonly<Record<string, string | IRuntimeModuleEntry>>;
  }): Promise<IRuntimeModuleDeployResult>;
  close(): Promise<void>;
}

async function generateSigningKeySet(): Promise<{ readonly kid: string; readonly keysJson: string }> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const kid = 'native-es256-1';
  const keysJson = JSON.stringify({
    keys: [{ ...privateJwk, kid, alg: 'ES256', use: 'sig' }],
  });
  return { kid, keysJson };
}

function domainsFor(platformDomain: string, projectsDomain: string): INativePlatformDomains {
  return {
    platformDomain,
    projectsDomain,
    platformHost: `platform.${platformDomain}`,
    authHost: `auth.${platformDomain}`,
    apiHost: `api.${platformDomain}`,
    idpHost: `idp.${platformDomain}`,
    codeHost: `code.${platformDomain}`,
    cdnHost: `cdn.${platformDomain}`,
  };
}

async function seedSystemSecrets(
  runtime: IRuntimeHostHandle,
  domains: INativePlatformDomains,
  secrets: {
    readonly kid: string;
    readonly keysJson: string;
    readonly internalSecret: string;
    readonly e2eSignInSecret: string;
    readonly e2eSignInAllowlist: string;
  },
): Promise<void> {
  const authOrigin = `https://${domains.authHost}`;
  const apiOrigin = `https://${domains.apiHost}`;
  const idpOrigin = `https://${domains.idpHost}`;
  const cabinetOrigin = `https://${domains.platformHost}`;
  const codeOrigin = `https://${domains.codeHost}`;

  const entries: readonly [string, string, string][] = [
    ['sys:idp', 'OIDC_ISSUER', idpOrigin],
    ['sys:idp', 'OIDC_CLIENT_ID', 'mosetta-local'],
    ['sys:auth', 'IDENTITY_ISSUER', authOrigin],
    ['sys:auth', 'IDENTITY_AUDIENCE', 'mosetta'],
    ['sys:auth', 'IDENTITY_SIGNING_KEYS', secrets.keysJson],
    ['sys:auth', 'IDENTITY_ACTIVE_KID', secrets.kid],
    ['sys:auth', 'IDENTITY_INTERNAL_SECRET', secrets.internalSecret],
    ['sys:auth', 'OIDC_ISSUER', idpOrigin],
    ['sys:auth', 'OIDC_CLIENT_ID', 'mosetta-local'],
    ['sys:auth', 'OIDC_CLIENT_SECRET', 'mosetta-local-secret'],
    ['sys:auth', 'CABINET_ORIGIN', cabinetOrigin],
    ['sys:auth', 'PLATFORM_ORIGIN', cabinetOrigin],
    ['sys:auth', 'E2E_SIGN_IN_SECRET', secrets.e2eSignInSecret],
    ['sys:auth', 'E2E_SIGN_IN_ALLOWLIST', secrets.e2eSignInAllowlist],
    ['sys:api', 'IDENTITY_ISSUER', authOrigin],
    ['sys:api', 'IDENTITY_INTERNAL_SECRET', secrets.internalSecret],
    ['sys:api', 'API_ORIGIN', apiOrigin],
    ['sys:platform', 'IDENTITY_ISSUER', authOrigin],
    ['sys:platform', 'API_ORIGIN', apiOrigin],
    ['sys:platform', 'CODE_ORIGIN', codeOrigin],
  ];

  await Promise.all(
    entries.map(([projectId, name, value]) => runtime.setSecret({ projectId, name, value })),
  );
}

/**
 * Boots a full Mosetta platform inside a single `mosetta-rt` process:
 * 1. Applies `@mosetta/tenancy` `REGISTRY_MIGRATIONS` to `registry.sqlite`.
 * 2. Seeds system role secrets via the loopback Control API (0 secrets in argv/logs).
 * 3. Bundles and deploys `sys:idp`, `sys:auth`, `sys:api`, and `sys:platform` into `PoolClass::System`.
 */
export async function startNativePlatform(
  options: INativePlatformOptions = {},
): Promise<INativePlatformHandle> {
  const platformDomain = options.platformDomain ?? 'mosetta.local';
  const projectsDomain = options.projectsDomain ?? `sites.${platformDomain}`;
  const domains = domainsFor(platformDomain, projectsDomain);
  const e2eSignInSecret = options.e2eSignInSecret ?? crypto.randomBytes(32).toString('hex');
  const e2eSignInAllowlist = options.e2eSignInAllowlist ?? 'owner@mosetta.local,editor@mosetta.local';
  const internalSecret = crypto.randomBytes(32).toString('hex');

  const ownsRuntime = !options.runtimeHandle;
  const runtime = options.runtimeHandle ?? await createRuntime({
    ...options,
    platformDomain,
    projectsDomain,
    disableRateLimit: options.disableRateLimit ?? true,
  });

  try {
    const [bundles, signingKeys] = await Promise.all([
      options.bundles ? Promise.resolve(options.bundles) : PlatformBundleBuilder.buildAll(),
      generateSigningKeySet(),
    ]);

    await runtime.migrateSql('registry', REGISTRY_MIGRATIONS);
    await seedSystemSecrets(runtime, domains, {
      kid: signingKeys.kid,
      keysJson: signingKeys.keysJson,
      internalSecret,
      e2eSignInSecret,
      e2eSignInAllowlist,
    });

    await Promise.all([
      runtime.deployModule({ tenantKey: 'sys:idp', entry: 'idp.mjs', modules: { 'idp.mjs': bundles.idp } }),
      runtime.deployModule({ tenantKey: 'sys:auth', entry: 'auth.mjs', modules: { 'auth.mjs': bundles.auth } }),
      runtime.deployModule({ tenantKey: 'sys:api', entry: 'api.mjs', modules: { 'api.mjs': bundles.api } }),
      runtime.deployModule({ tenantKey: 'sys:platform', entry: 'platform.mjs', modules: { 'platform.mjs': bundles.platform } }),
    ]);

    const close = async (): Promise<void> => {
      if (ownsRuntime) await runtime.close();
    };

    return {
      runtime,
      domains,
      e2eSignInSecret,
      deployProject({ projectId, palette = 'main', entry = 'index.mjs', modules }): Promise<IRuntimeModuleDeployResult> {
        return runtime.deployModule({
          tenantKey: `prj:${projectId}:${palette}`,
          entry,
          modules,
        });
      },
      close,
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    if (ownsRuntime) await runtime.close();
    throw error;
  }
}
