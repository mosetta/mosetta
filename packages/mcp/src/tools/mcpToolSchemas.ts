import type { IContentMutationTarget } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import { ProjectAllowances } from '@mosetta/server-action/access';
import { parsePreviewOverride } from '@mosetta/server/previewOverride';
import { ScoutError, SiteAddressValidator } from '@mosetta/web-scout';
import type { TDevice } from '@mosetta/web-scout';
import { McpToolError } from '../errors';

export type TContentKind = 'pages' | 'prefabs';
export type TToolArgs = Readonly<Record<string, unknown>>;

export interface IStringArgSpec {
  readonly pattern: RegExp;
  readonly expected: string;
}

const SITE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const DRAFT_ID_RE = /^[a-z0-9][a-z0-9-]{5,63}$/;
const TARGET_KEYS = new Set(['resourceId', 'incarnation', 'accessVersion']);
const TARGET_FIELD_MAX = 512;

export const PATTERN_RE = /^\/[^\s#]*$/;
export const HTTP_URL_RE = /^https?:\/\/\S+$/;

function isBoundedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TARGET_FIELD_MAX;
}

function isPositiveSafeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

/** Shared JSON Schema fragments exposed by Mosetta's content and asset MCP tools. */
export const MCP_TOOL_SCHEMAS = {
  SITE: { type: 'string', description: 'the site, as list_sites names it' },
  SCOPE: {
    type: 'string',
    description: 'a resource scope ID from list_scopes; choose the target explicitly when creating a page or prefab',
  },
  NAME: { type: 'string', description: 'the page (or prefab) name, as list_pages names it' },
  KIND: { type: 'string', enum: ['pages', 'prefabs'], description: 'pages (default) or prefabs' },
  DRAFT: { type: 'string', description: 'the draft id' },
  TARGET: {
    type: 'object',
    description: 'the exact opaque resource target returned by list_pages, read_page or creation; pass it unchanged',
    properties: {
      resourceId: { type: 'string', minLength: 1, maxLength: TARGET_FIELD_MAX },
      incarnation: { type: 'string', minLength: 1, maxLength: TARGET_FIELD_MAX },
      accessVersion: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    },
    required: ['resourceId', 'incarnation', 'accessVersion'],
    additionalProperties: false,
  },
  NODE: {
    type: 'object',
    description: 'a block node: {id (unique in the page), reference (a block reference from list_blocks), settings?, slot?, children: [nodes]}',
    required: ['id', 'reference', 'children'],
  },
  NEW_NODE: {
    type: 'object',
    description: 'a block: {reference (from list_blocks), id?, settings?, slot?, children?: [blocks]}',
    required: ['reference'],
  },
  FIELD: {
    type: 'object',
    description: 'an open field: {node: a block\'s id in the prefab, setting: one of its settings, label?: what the placement\'s form calls it}',
    required: ['node', 'setting'],
  },
  OVERRIDE: {
    type: 'string',
    description: 'blocks taken from drafts of the site\'s palette (build_draft): `<palette>.<block>:<draft>`, comma-separated, or a whole draft `<palette>:<draft>`',
  },
} as const;

/**
 * Pure argument parsers and schema constructors shared by content and asset MCP toolsets.
 * Throws `McpToolError` with clear guidance when a model supplies invalid arguments.
 */
export class McpToolArgs {
  static schema(
    properties: Readonly<Record<string, unknown>>,
    required: readonly string[] = [],
  ): Readonly<Record<string, unknown>> {
    return { type: 'object', properties, required, additionalProperties: false };
  }

  static stringArg(args: TToolArgs, key: string, spec: IStringArgSpec): string {
    const value = args[key];
    if (typeof value !== 'string' || !spec.pattern.test(value)) {
      throw new McpToolError(`${key}: ${spec.expected}`);
    }
    return value;
  }

  static siteName(site: unknown): string {
    if (typeof site !== 'string' || !SITE_RE.test(site)) {
      throw new McpToolError('site: a site name as list_sites gives it');
    }
    return site;
  }

  static site(args: TToolArgs): string {
    return McpToolArgs.siteName(args.site);
  }

  static publicHttpUrl(args: TToolArgs, key: string): string {
    const value = McpToolArgs.stringArg(args, key, { pattern: HTTP_URL_RE, expected: 'an http(s) address' });
    try {
      return SiteAddressValidator.parseHttpUrl(value).toString();
    } catch (caught) {
      if (caught instanceof ScoutError) {
        throw new McpToolError(`${key}: ${caught.message}`);
      }
      throw Errors.toError(caught);
    }
  }

  static scope(args: TToolArgs): string {
    if (!ProjectAllowances.isId(args.scopeId)) {
      throw new McpToolError('scopeId: an explicit scope ID from list_scopes');
    }
    return args.scopeId;
  }

  static name(args: TToolArgs): string {
    return McpToolArgs.stringArg(args, 'name', {
      pattern: NAME_RE,
      expected: 'a page name — lowerCamel letters and digits',
    });
  }

  static draft(args: TToolArgs): string {
    return McpToolArgs.stringArg(args, 'draftId', {
      pattern: DRAFT_ID_RE,
      expected: 'a draft id as list_pages or create_draft gives it',
    });
  }

  static kind(args: TToolArgs): TContentKind {
    if (args.kind === undefined) return 'pages';
    if (args.kind === 'pages' || args.kind === 'prefabs') return args.kind;
    throw new McpToolError('kind: pages or prefabs');
  }

  static int(args: TToolArgs, key: string, min: number): number | undefined {
    const value = args[key];
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || (value as number) < min) {
      throw new McpToolError(`${key}: an integer of at least ${min}`);
    }
    return value as number;
  }

  static device(args: TToolArgs): TDevice {
    if (args.device === undefined) return 'desktop';
    if (args.device === 'desktop' || args.device === 'mobile') return args.device;
    throw new McpToolError('device: desktop or mobile');
  }

  static object(args: TToolArgs, key: string): Record<string, unknown> {
    const value = args[key];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new McpToolError(`${key}: an object`);
    }
    return value as Record<string, unknown>;
  }

  static target(args: TToolArgs): IContentMutationTarget {
    const target = McpToolArgs.object(args, 'target');
    const hasUnknownKey = Object.keys(target).some((key) => !TARGET_KEYS.has(key));
    if (
      hasUnknownKey
      || !isBoundedString(target.resourceId)
      || !isBoundedString(target.incarnation)
      || !isPositiveSafeInt(target.accessVersion)
    ) {
      throw new McpToolError('target: the exact managed target returned by list_pages, read_page or creation');
    }
    return target as unknown as IContentMutationTarget;
  }

  static override(args: TToolArgs): string | null {
    if (args.override === undefined) return null;
    const override = parsePreviewOverride(typeof args.override === 'string' ? args.override : null);
    if (!override) {
      throw new McpToolError('override: `<palette>.<block>:<draft>`, comma-separated, or `<palette>:<draft>`');
    }
    return override.key;
  }
}
