import { IdentityError } from '@mosetta/identity';
import type { TCodeIoProps } from '@mosetta/host-platform/authorities';
import type {
  IPreviewInvocationProps,
  IResourceReadInvocationProps,
  IRootPersonalInvocationProps,
  IRootPlatformInvocationProps,
} from '@mosetta/host-platform/bridges';
import type { ICallerOutboundProps, ISecretsGrantProps } from '@mosetta/host-platform/host';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import { capabilityFetchOf } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { createStoreCapability } from '@mosetta/server/storeGrant';
import type { IHostStoreGrant } from '@mosetta/server/storeGrant';
import type { IServiceInvocationProps } from '@mosetta/services';
import type { IStoreCapability } from '@mosetta/stores';

export interface IVpsHostExportsOptions {
  /** Fetch implementation for store capabilities (defaults to `capabilityFetchOf()`). */
  readonly storeFetch?: () => typeof fetch | undefined;
  /** Opens a project's business SQL database RPC by project ID. */
  readonly projectDatabase?: (projectId: string) => IDatabaseRpc | null;
  /** Returns the sealed project secrets service, if configured. */
  readonly secrets?: () => ProjectSecrets | null;
  /** Optional cabinet project ID whose secrets may not be read via generic `SecretsCapability`. */
  readonly cabinetProjectId?: () => string | null | undefined;
  readonly callerOutbound?: (request: Request, props: ICallerOutboundProps) => Promise<Response>;
  readonly personalMemory?: (request: Request, props: IRootPersonalInvocationProps) => Promise<Response>;
  readonly platformControl?: (request: Request, props: IRootPlatformInvocationProps) => Promise<Response>;
  readonly codeIo?: (request: Request, props: TCodeIoProps) => Promise<Response>;
  readonly serviceInvocation?: (request: Request, props: IServiceInvocationProps) => Promise<Response>;
  readonly serviceCallback?: (request: Request, props: IServiceInvocationProps) => Promise<Response>;
  readonly resourceReadInvocation?: (request: Request, props: IResourceReadInvocationProps) => Promise<Response>;
  readonly previewRead?: (request: Request, props: IPreviewInvocationProps) => Promise<Response>;
}

export interface IVpsHostExports extends Record<string, unknown> {
  readonly StoreCapability: (options: { readonly props: IHostStoreGrant }) => IStoreCapability;
  readonly DatabaseCapability: (options: { readonly props: { readonly project: string } }) => IDatabaseRpc;
  readonly SecretsCapability: (options: { readonly props: ISecretsGrantProps }) => {
    get(name: string): Promise<string | null>;
  };
  readonly CallerOutbound?: (options: { readonly props: ICallerOutboundProps }) => ICallerFetch;
  readonly PersonalMemory?: (options: { readonly props: IRootPersonalInvocationProps }) => ICallerFetch;
  readonly PlatformControl?: (options: { readonly props: IRootPlatformInvocationProps }) => ICallerFetch;
  readonly CodeIo?: (options: { readonly props: TCodeIoProps }) => ICallerFetch;
  readonly ServiceInvocation?: (options: { readonly props: IServiceInvocationProps }) => ICallerFetch;
  readonly ServiceCallback?: (options: { readonly props: IServiceInvocationProps }) => ICallerFetch;
  readonly ResourceReadInvocation?: (options: { readonly props: IResourceReadInvocationProps }) => ICallerFetch;
  readonly PreviewRead?: (options: { readonly props: IPreviewInvocationProps }) => ICallerFetch;
}

function fetcherFactory<TProps>(
  handler: ((request: Request, props: TProps) => Promise<Response>) | undefined,
): ((options: { readonly props: TProps }) => ICallerFetch) | undefined {
  if (!handler) return undefined;
  return ({ props }) => ({
    fetch: (request: Request) => handler(request, props),
  });
}

/**
 * Builds portable in-process `IHostContext.exports` factories for VPS hosts without Cloudflare
 * `WorkerEntrypoint` classes or Durable Object bindings.
 */
export function createVpsHostExports(options: IVpsHostExportsOptions): IVpsHostExports {
  const exportsObj: IVpsHostExports = {
    StoreCapability: ({ props }) => createStoreCapability(props, options.storeFetch?.() ?? capabilityFetchOf()),
    DatabaseCapability: ({ props }) => {
      const open = (): IDatabaseRpc => {
        const db = options.projectDatabase?.(props.project) ?? null;
        if (!db) throw new Error('No project database is configured for this host');
        return db;
      };
      return {
        query: (sql, params) => open().query(sql, params),
        batch: (statements) => open().batch(statements),
        migrate: (migrations) => open().migrate(migrations),
      };
    },
    SecretsCapability: ({ props }) => ({
      async get(name: string): Promise<string | null> {
        const secrets = options.secrets?.() ?? null;
        if (!secrets) throw new Error(`No secrets are configured on this host (requested ${name})`);
        const cabinetId = options.cabinetProjectId?.()?.trim();
        if (cabinetId && cabinetId === props.project) {
          throw new Error('Cabinet secrets require a typed Root operation');
        }
        return secrets.resolve(props.project, props.namespace, props.module, name);
      },
    }),
    ...(options.callerOutbound ? { CallerOutbound: fetcherFactory(options.callerOutbound) } : {}),
    ...(options.personalMemory ? { PersonalMemory: fetcherFactory(options.personalMemory) } : {}),
    ...(options.platformControl ? { PlatformControl: fetcherFactory(options.platformControl) } : {}),
    ...(options.codeIo ? { CodeIo: fetcherFactory(options.codeIo) } : {}),
    ...(options.serviceInvocation ? { ServiceInvocation: fetcherFactory(options.serviceInvocation) } : {}),
    ...(options.serviceCallback ? { ServiceCallback: fetcherFactory(options.serviceCallback) } : {}),
    ...(options.resourceReadInvocation ? { ResourceReadInvocation: fetcherFactory(options.resourceReadInvocation) } : {}),
    ...(options.previewRead ? { PreviewRead: fetcherFactory(options.previewRead) } : {}),
  };
  return exportsObj;
}

/** Creates an `IHostContext` carrying portable VPS capability exports and an optional `waitUntil` hook. */
export function createVpsHostContext(
  exportsObj: IVpsHostExports,
  waitUntil?: (work: Promise<unknown>) => void,
): IHostContext {
  return {
    exports: exportsObj,
    ...(waitUntil ? { waitUntil } : {}),
  };
}

/** Default fallback response for unconfigured private capability entrypoints. */
export function unavailableCapabilityResponse(): Promise<Response> {
  const err = new IdentityError('IDENTITY_UNAVAILABLE');
  return Promise.resolve(Response.json(
    { error: { code: err.code, message: err.message } },
    { status: err.status, headers: { 'cache-control': 'no-store' } },
  ));
}
