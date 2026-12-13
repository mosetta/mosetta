import { ACTION_CAPABILITIES } from '@mosetta/server-action/core';
import type { IDescribedAction, TActionCapability } from '@mosetta/server-action/core';

function declaredCapabilities(value: unknown): readonly TActionCapability[] | null {
  if (!Array.isArray(value)) return null;
  const known = ACTION_CAPABILITIES.filter((capability) => (value as readonly unknown[]).includes(capability));
  return value.length === known.length ? known : null;
}

// Mirror only the reviewed schema and metadata. An external catalog cannot add platform permissions.
function externalTool(raw: Record<string, unknown>): Pick<IDescribedAction, 'input' | 'mcp' | 'stream'> {
  const { input, mcp, stream } = raw;
  if (!mcp || typeof mcp !== 'object' || raw.permission || !input || typeof input !== 'object' || Array.isArray(input)) return { input: {} };
  const { name, description, readOnly } = mcp as Record<string, unknown>;
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name) || typeof description !== 'string'
    || !description.trim() || description.length > 2000 || JSON.stringify(input).length > 32_768) return { input: {} };
  return {
    input: input as Record<string, unknown>,
    mcp: { name, description, readOnly: readOnly === true },
    ...(stream === true ? { stream } : {}),
  };
}

export function declaredAction(value: unknown): IDescribedAction | null {
  if (!value || typeof value !== 'object') return null;
  const { name, description, capabilities, optionalCapabilities } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(name)) return null;
  const required = declaredCapabilities(capabilities);
  const optional = declaredCapabilities(optionalCapabilities ?? []);
  return required && optional ? {
    name, description: typeof description === 'string' ? description.slice(0, 500) : '',
    ...externalTool(value as Record<string, unknown>),
    capabilities: required, optionalCapabilities: optional,
  } : null;
}
