import crypto from 'node:crypto';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { createRuntime } from '../runner/runtimeProcess';
import type {
  IRuntimeHostHandle,
  IRuntimeHostOptions,
  IRuntimeModuleDeployResult,
  IRuntimeModuleEntry,
  TRuntimeContextPolicy,
} from '../types/runtimeTypes';
import { EMPTY_CODE_INDEX_JSON, NATIVE_PLATFORM_MIGRATIONS } from './nativeSchema';
import { PlatformBundleBuilder } from './platformBundles';
import type { IPlatformBundleSet } from './platformBundles';

export interface INativePlatformOptions extends IRuntimeHostOptions {
  readonly e2eSignInSecret?: string;
  readonly e2eSignInAllowlist?: string;
  readonly operatorToken?: string;
  readonly s3AccessKeyId?: string;
  readonly s3SecretAccessKey?: string;
  readonly telemetrySecret?: string;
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
  readonly s3Host: string;
}

export interface INativePlatformHandle extends AsyncDisposable {
  readonly runtime: IRuntimeHostHandle;
  readonly domains: INativePlatformDomains;
  readonly e2eSignInSecret: string;
  readonly operatorToken: string;
  deployProject(options: {
    readonly projectId: string;
    readonly palette?: string;
    readonly contextPolicy?: TRuntimeContextPolicy;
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
    s3Host: `s3.${platformDomain}`,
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
    readonly operatorToken: string;
    readonly s3AccessKeyId: string;
    readonly s3SecretAccessKey: string;
    readonly telemetrySecret: string;
    readonly secretsKek: string;
  },
): Promise<void> {
  const authOrigin = `https://${domains.authHost}`;
  const apiOrigin = `https://${domains.apiHost}`;
  const idpOrigin = `https://${domains.idpHost}`;
  const cabinetOrigin = `https://${domains.platformHost}`;
  const codeOrigin = `https://${domains.codeHost}`;
  const cdnOrigin = `https://${domains.cdnHost}`;
  const s3Origin = `https://${domains.s3Host}`;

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
    ['sys:api', 'PROJECTS_DOMAIN', domains.projectsDomain],
    ['sys:api', 'MOSETTA_OPERATOR_TOKEN', secrets.operatorToken],
    ['sys:api', 'S3_PUBLIC_ORIGIN', s3Origin],
    ['sys:api', 'CDN_PUBLIC_ORIGIN', cdnOrigin],
    ['sys:api', 'S3_ACCESS_KEY_ID', secrets.s3AccessKeyId],
    ['sys:api', 'S3_SECRET_ACCESS_KEY', secrets.s3SecretAccessKey],
    ['sys:platform', 'IDENTITY_ISSUER', authOrigin],
    ['sys:platform', 'IDENTITY_INTERNAL_SECRET', secrets.internalSecret],
    ['sys:platform', 'API_ORIGIN', apiOrigin],
    ['sys:platform', 'CODE_ORIGIN', codeOrigin],
    ['sys:platform', 'PLATFORM_ORIGIN', cabinetOrigin],
    ['sys:platform', 'PLATFORM_DOMAIN', domains.platformDomain],
    ['sys:platform', 'PROJECTS_DOMAIN', domains.projectsDomain],
    ['sys:platform', 'SECRETS_KEK', secrets.secretsKek],
  ];

  await Promise.all(
    entries.map(([projectId, name, value]) => runtime.setSecret({ projectId, name, value })),
  );
}

function buildSiteWrapperModule(domains: INativePlatformDomains, internalSecret: string, telemetrySecret: string): string {
  const cfgJson = JSON.stringify({
    authOrigin: `https://${domains.authHost}`,
    platformOrigin: `https://${domains.platformHost}`,
    cdnOrigin: `https://${domains.cdnHost}`,
    internalSecret,
    telemetrySecret,
  });
  return [
    'import siteWorker from "./site-core.mjs";',
    `const HOST_CONFIG = ${cfgJson};`,
    'export default {',
    '  fetch(request, env) {',
    '    return siteWorker.fetch(request, env, HOST_CONFIG);',
    '  },',
    '};',
  ].join('\n');
}

interface IPlatformSecretsBundle {
  readonly e2eSignInSecret: string;
  readonly e2eSignInAllowlist: string;
  readonly operatorToken: string;
  readonly internalSecret: string;
  readonly s3AccessKeyId: string;
  readonly s3SecretAccessKey: string;
  readonly telemetrySecret: string;
  readonly secretsKek: string;
}

function buildPlatformSecrets(options: INativePlatformOptions): IPlatformSecretsBundle {
  return {
    e2eSignInSecret: options.e2eSignInSecret ?? crypto.randomBytes(32).toString('hex'),
    e2eSignInAllowlist: options.e2eSignInAllowlist
      ?? 'owner@mosetta.local,editor@mosetta.local,testowner@mosetta.dev,testeditor@mosetta.dev',
    operatorToken: options.operatorToken ?? crypto.randomBytes(32).toString('hex'),
    internalSecret: crypto.randomBytes(32).toString('hex'),
    s3AccessKeyId: options.s3AccessKeyId ?? `mk_${crypto.randomBytes(8).toString('hex')}`,
    s3SecretAccessKey: options.s3SecretAccessKey ?? crypto.randomBytes(24).toString('hex'),
    telemetrySecret: options.telemetrySecret ?? crypto.randomBytes(32).toString('hex'),
    secretsKek: crypto.randomBytes(32).toString('hex'),
  };
}

/**
 * Boots a full Mosetta platform inside a single `mosetta-rt` process:
 * 1. Applies `@mosetta/tenancy` `REGISTRY_MIGRATIONS` + `NATIVE_PLATFORM_MIGRATIONS` to `registry.sqlite`.
 * 2. Configures `mosetta-storage` S3Gateway (SigV4 presigned PUTs on `s3.*` + zero-V8 `code.*`/`cdn.*`).
 * 3. Seeds system role secrets via the loopback Control API (0 secrets in argv/logs).
 * 4. Bundles and deploys `sys:idp`, `sys:auth`, `sys:api`, `sys:platform`, and the shared site gate (`prj:*:main`).
 */
export async function startNativePlatform(
  options: INativePlatformOptions = {},
): Promise<INativePlatformHandle> {
  const platformDomain = options.platformDomain ?? 'mosetta.local';
  const projectsDomain = options.projectsDomain ?? `sites.${platformDomain}`;
  const domains = domainsFor(platformDomain, projectsDomain);
  const secrets = buildPlatformSecrets(options);

  const ownsRuntime = !options.runtimeHandle;
  const runtime = options.runtimeHandle ?? await createRuntime({
    ...options,
    platformDomain,
    projectsDomain,
    disableRateLimit: options.disableRateLimit ?? true,
    env: {
      ...(options.env ?? process.env),
      S3_ACCESS_KEY_ID: secrets.s3AccessKeyId,
      S3_SECRET_ACCESS_KEY: secrets.s3SecretAccessKey,
      S3_REGION: 'auto',
    },
  });

  try {
    const [bundles, signingKeys] = await Promise.all([
      options.bundles ? Promise.resolve(options.bundles) : PlatformBundleBuilder.buildAll(),
      generateSigningKeySet(),
    ]);

    await runtime.migrateSql('registry', [...REGISTRY_MIGRATIONS, ...NATIVE_PLATFORM_MIGRATIONS]);
    await seedSystemSecrets(runtime, domains, {
      kid: signingKeys.kid,
      keysJson: signingKeys.keysJson,
      ...secrets,
    });
    await runtime.putObject({
      bucket: 'code',
      key: 'projects/platform/index.json',
      body: EMPTY_CODE_INDEX_JSON,
      contentType: 'application/json; charset=utf-8',
    });

    const deployTasks: Promise<IRuntimeModuleDeployResult>[] = [
      runtime.deployModule({ tenantKey: 'sys:idp', entry: 'idp.mjs', modules: { 'idp.mjs': bundles.idp } }),
      runtime.deployModule({ tenantKey: 'sys:auth', entry: 'auth.mjs', modules: { 'auth.mjs': bundles.auth } }),
      runtime.deployModule({ tenantKey: 'sys:api', entry: 'api.mjs', modules: { 'api.mjs': bundles.api } }),
      runtime.deployModule({ tenantKey: 'sys:platform', entry: 'platform.mjs', modules: { 'platform.mjs': bundles.platform } }),
    ];
    if (bundles.site) {
      deployTasks.push(
        runtime.deployModule({
          tenantKey: 'prj:*:main',
          bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'INVOKE:sys:platform', 'INVOKE:sys:auth'],
          entry: 'site.mjs',
          modules: {
            'site.mjs': buildSiteWrapperModule(domains, secrets.internalSecret, secrets.telemetrySecret),
            'site-core.mjs': bundles.site,
          },
        }),
      );
    }
    await Promise.all(deployTasks);

    const close = async (): Promise<void> => {
      if (ownsRuntime) await runtime.close();
    };

    return {
      runtime,
      domains,
      e2eSignInSecret: secrets.e2eSignInSecret,
      operatorToken: secrets.operatorToken,
      deployProject({ projectId, palette = 'main', entry = 'index.mjs', modules, contextPolicy }): Promise<IRuntimeModuleDeployResult> {
        return runtime.deployModule({
          tenantKey: `prj:${projectId}:${palette}`,
          entry,
          modules,
          contextPolicy,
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
