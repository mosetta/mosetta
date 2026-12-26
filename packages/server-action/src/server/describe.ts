import { parseExtensionPoints } from '@mosetta/core/internal';
import { z, ZodType } from 'zod';
import { ACTION_CAPABILITIES } from '../core/core';
import type { IDescribedAction, IDescribedHandler, IDescribedPermission, IModuleDescription, TActionCapability } from '../core/core';
import { ServerActionInvariantError } from '../errors';
import { ACTION_ABOUT, ENDPOINT_ABOUT } from './definitions';
import type { ICreateSchema, IMarkedAction, IMarkedEndpoint } from './definitions';
import { cacheOffer } from './cacheValidation';
import { ZodJsonSchemaConverter } from './jsonSchema';

function inputSchemaOf(target: unknown): Record<string, unknown> {
  try {
    const prototype = (target as { prototype?: { createSchema?: (b: ICreateSchema) => ZodType<unknown> } }).prototype;
    const schema = prototype?.createSchema?.call(Object.create(prototype ?? null), { builder: z });
    return ZodJsonSchemaConverter.convert(schema as never);
  } catch {
    // fallback: action prototype schema failed during static description; expose open input schema
    return {};
  }
}

function collectPermission(
  declared: Map<string, IDescribedPermission>,
  permission: IDescribedPermission | undefined,
): void {
  if (!permission) return;
  const existing = declared.get(permission.name);
  if (existing) {
    if (existing.target !== permission.target || existing.title !== permission.title || existing.about !== permission.about) {
      throw new ServerActionInvariantError(
        'CONFLICTING_PERMISSION',
        `conflicting permission declaration for "${permission.name}"`,
        { status: 400, exposure: 'internal' },
      );
    }
    return;
  }
  declared.set(permission.name, {
    name: permission.name,
    target: permission.target,
    title: permission.title,
    about: permission.about,
  });
}

function describedToolName(name: string, tool: boolean | { readonly name?: string } | undefined): string | undefined {
  if (!tool) return undefined;
  return typeof tool === 'object' && tool.name ? tool.name : name;
}

function describedAddress(address: boolean | { readonly route?: string } | undefined): { readonly route?: string } | undefined {
  if (!address) return undefined;
  return typeof address === 'object' && address.route ? { route: address.route } : {};
}

const KNOWN_CAPABILITIES = new Set<string>(ACTION_CAPABILITIES);

function normalizeCapabilities(actionName: string, list: readonly TActionCapability[] | undefined): TActionCapability[] {
  if (!list?.length) return [];
  const out: TActionCapability[] = [];
  for (const cap of list) {
    if (typeof cap !== 'string' || !KNOWN_CAPABILITIES.has(cap)) {
      throw new ServerActionInvariantError(
        'INVALID_CAPABILITY',
        `action "${actionName}" declares unknown capability "${String(cap)}"`,
        { status: 400, exposure: 'internal' },
      );
    }
    if (!out.includes(cap)) out.push(cap);
  }
  return out;
}

function validateBlockSettingsParity(
  marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>,
  capabilities: readonly TActionCapability[],
  optionalCapabilities: readonly TActionCapability[],
): void {
  const declaresBlock = capabilities.includes('block.settings') || optionalCapabilities.includes('block.settings');
  const tokenBlock = Boolean(marked.tokenBlockContext);
  if (declaresBlock && !tokenBlock) {
    throw new ServerActionInvariantError(
      'CAPABILITY_MISMATCH',
      `action "${marked.name}" declares 'block.settings' on @DiServerAction, so its token must set blockContext: true`,
      { status: 400, exposure: 'internal' },
    );
  }
  if (!declaresBlock && tokenBlock) {
    throw new ServerActionInvariantError(
      'CAPABILITY_MISMATCH',
      `action "${marked.name}" sets blockContext: true on its token, so @DiServerAction must declare 'block.settings' in capabilities or optionalCapabilities`,
      { status: 400, exposure: 'internal' },
    );
  }
}

function assertServiceMethod(
  service: unknown,
  spec: { readonly methodName: string; readonly errorCode: string; readonly detail: string },
): void {
  const prototype = (service as { prototype?: Record<string, unknown> } | null)?.prototype;
  if (typeof prototype?.[spec.methodName] !== 'function') {
    throw new ServerActionInvariantError(spec.errorCode, spec.detail, {
      status: 400,
      exposure: 'internal',
    });
  }
}

function assertActionMethods(
  service: unknown,
  marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>,
): void {
  assertServiceMethod(service, {
    methodName: 'authorize',
    errorCode: 'MISSING_AUTHORIZE',
    detail: `action "${marked.name}" must implement an explicit authorize(access) method`,
  });
  const handlerMethod = marked.stream ? 'stream' : 'action';
  assertServiceMethod(service, {
    methodName: handlerMethod,
    errorCode: 'INVALID_ACTION_HANDLER',
    detail: `action "${marked.name}" must implement ${handlerMethod}()`,
  });
}

function mcpOffer(marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>): Pick<IDescribedAction, 'mcp'> {
  const { name, about } = marked;
  const mcp = about?.mcp;
  if (mcp === undefined) return {};
  if (!mcp || typeof mcp.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(mcp.name)
    || typeof mcp.description !== 'string' || !mcp.description.trim() || mcp.description.length > 2000
    || (mcp.readOnly !== undefined && typeof mcp.readOnly !== 'boolean')) {
    throw new ServerActionInvariantError('INVALID_MCP_TOOL', `Invalid MCP declaration for "${name}"`, { status: 400 });
  }
  return { mcp: { name: mcp.name, description: mcp.description, ...(mcp.readOnly !== undefined ? { readOnly: mcp.readOnly } : {}) } };
}

function providesOffer(marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>): Pick<IDescribedAction, 'provides'> {
  const raw = marked.about?.provides;
  if (raw === undefined) return {};
  const parsed = parseExtensionPoints(raw);
  if (!parsed || parsed.length === 0) {
    throw new ServerActionInvariantError(
      'INVALID_EXTENSION_POINT',
      `action "${marked.name}" declares an invalid extension point in provides`,
      { status: 400, exposure: 'internal' },
    );
  }
  return { provides: parsed };
}

function optionalActionFields(
  marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>,
  optionalCapabilities: readonly TActionCapability[],
): Partial<IDescribedAction> {
  const about = marked.about;
  const tool = describedToolName(marked.name, about?.tool);
  const address = describedAddress(about?.address);
  return {
    ...(optionalCapabilities.length ? { optionalCapabilities } : {}),
    ...(about?.permission ? { permission: about.permission } : {}),
    ...(about?.remote !== undefined ? { remote: about.remote } : {}),
    ...(marked.stream ? { stream: true } : {
      ...(tool ? { tool } : {}),
      ...(about?.readOnly ? { readOnly: true } : {}),
      ...(address ? { address } : {}),
    }),
  };
}

function describeActionEntry(
  service: unknown,
  marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>,
): IDescribedAction {
  assertActionMethods(service, marked);
  const input = inputSchemaOf(service);
  const about = marked.about;
  const capabilities = normalizeCapabilities(marked.name, about?.capabilities);
  const optionalCapabilities = normalizeCapabilities(marked.name, about?.optionalCapabilities)
    .filter((cap) => !capabilities.includes(cap));
  validateBlockSettingsParity(marked, capabilities, optionalCapabilities);
  return {
    ...mcpOffer(marked),
    ...providesOffer(marked),
    ...cacheOffer(service, marked, { capabilities, optionalCapabilities }),
    name: marked.name,
    description: about?.description ?? '',
    input,
    capabilities,
    ...optionalActionFields(marked, optionalCapabilities),
  };
}

function describeEndpointEntry(
  service: unknown,
  marked: NonNullable<IMarkedEndpoint[typeof ENDPOINT_ABOUT]>,
): IDescribedHandler {
  assertServiceMethod(service, {
    methodName: 'authorize',
    errorCode: 'MISSING_AUTHORIZE',
    detail: `endpoint "${marked.name}" must implement an explicit authorize(call) method`,
  });
  assertServiceMethod(service, {
    methodName: 'handle',
    errorCode: 'INVALID_ACTION_HANDLER',
    detail: `endpoint "${marked.name}" must implement handle(call)`,
  });
  let settings: Record<string, unknown> | null = null;
  try {
    settings = marked.about?.settings ? ZodJsonSchemaConverter.convert(marked.about.settings(z) as never) : null;
  } catch {
    // fallback: endpoint settings schema failed during static description; omit settings form
    settings = null;
  }
  return {
    name: marked.name,
    ...(marked.about?.title ? { title: marked.about.title } : {}),
    description: marked.about?.description ?? '',
    ...(marked.about?.route ? { route: marked.about.route } : {}),
    ...(settings ? { settings } : {}),
    ...(marked.about?.permission ? { permission: marked.about.permission } : {}),
  };
}

/** Introspects decorated server-side service classes to produce an `IModuleDescription`. */
export class ServiceDescriber {
  static describe(services: readonly unknown[]): IModuleDescription {
    const actions: IDescribedAction[] = [];
    const handlers: IDescribedHandler[] = [];
    const declared = new Map<string, IDescribedPermission>();
    for (const service of services) {
      const action = (service as IMarkedAction | null)?.[ACTION_ABOUT];
      if (action) {
        collectPermission(declared, action.about?.permission);
        actions.push(describeActionEntry(service, action));
      }
      const endpoint = (service as IMarkedEndpoint | null)?.[ENDPOINT_ABOUT];
      if (endpoint) {
        collectPermission(declared, endpoint.about?.permission);
        handlers.push(describeEndpointEntry(service, endpoint));
      }
    }
    const permissions = [...declared.values()];
    return { actions, handlers, ...(permissions.length ? { permissions } : {}) };
  }
}
