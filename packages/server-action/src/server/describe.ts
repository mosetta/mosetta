import { z, ZodType } from 'zod';
import type { IDescribedAction, IDescribedHandler, IDescribedPermission, IModuleDescription } from '../core/core';
import { ServerActionInvariantError } from '../errors';
import { ACTION_ABOUT, ENDPOINT_ABOUT } from './definitions';
import type { ICreateSchema, IMarkedAction, IMarkedEndpoint } from './definitions';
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

function describeActionEntry(
  service: unknown,
  marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>,
): IDescribedAction {
  const input = inputSchemaOf(service);
  const about = marked.about;
  const base = {
    name: marked.name,
    description: about?.description ?? '',
    input,
    ...(about?.permission ? { permission: about.permission } : {}),
  };
  if (marked.stream) return { ...base, stream: true };
  const tool = describedToolName(marked.name, about?.tool);
  const address = describedAddress(about?.address);
  return {
    ...base,
    ...(tool ? { tool } : {}),
    ...(about?.readOnly ? { readOnly: true } : {}),
    ...(address ? { address } : {}),
  };
}

function describeEndpointEntry(
  marked: NonNullable<IMarkedEndpoint[typeof ENDPOINT_ABOUT]>,
): IDescribedHandler {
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
        handlers.push(describeEndpointEntry(endpoint));
      }
    }
    const permissions = [...declared.values()];
    return { actions, handlers, ...(permissions.length ? { permissions } : {}) };
  }
}

/**
 * What a module offers: every action and handler it holds, in its author's words.
 *
 * @deprecated Use ServiceDescriber.describe(...) instead.
 */
export function describeServices(services: readonly unknown[]): IModuleDescription {
  return ServiceDescriber.describe(services);
}
