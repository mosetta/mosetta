// Zod schema FACTORIES. Zod is injected (the isolate glue carries
// zod, monoliths stay lean) — this package has zero runtime deps. An action embeds these into its input
// schema via `createSchema({ builder })`, so deep structural validation happens at the RPC boundary.
import type { z as Z } from 'zod';
import {
  CANONICAL_REFERENCE_RE,
  ENTITY_NAME_RE,
  IModuleTreeNodeDoc,
  PAGE_HISTORY_LIMIT,
} from './model';

export function createContentSchemas(z: typeof Z) {
  const canonicalReference = z.string().regex(
    CANONICAL_REFERENCE_RE,
    'expected a canonical module reference (_ns_<ns>_t_<type>_n_<name>_v_<version>)',
  );
  const entityName = z.string().regex(ENTITY_NAME_RE, 'expected a lowerCamel alphanumeric entity name');
  const revision = z.number().int().positive();
  const prefabType = z.enum(['page', 'unit']);
  const revisionStatus = z.enum(['draft', 'published', 'archived']);
  const settings = z.record(z.string(), z.unknown());

  const treeNode: Z.ZodType<IModuleTreeNodeDoc> = z.lazy(() => z.object({
    id: z.string().min(1),
    reference: canonicalReference,
    children: z.array(treeNode),
    slot: z.string().min(1).optional(),
    settings: settings.optional(),
    // effective-ssr flag (SSR epic stage 4) — zod strips unknown keys, so the field MUST be
    // declared or every save silently loses it
    ssr: z.boolean().optional(),
  }));

  const pageBody = z.object({
    id: z.string().min(1),
    reference: canonicalReference,
    pattern: z.string().regex(/^\//, 'route pattern must start with /'),
    fallback: canonicalReference.optional(),
    devOnly: z.boolean().optional(),
    settings: settings.optional(),
    children: z.array(treeNode),
    ssr: z.boolean().optional(),
  });

  const pageAction = z.object({
    type: z.enum(['insert', 'remove', 'settings', 'ssr', 'paste', 'cut', 'move']),
    nodeId: z.string().min(1),
    reference: canonicalReference.optional(),
  });

  // history and redo are DECLARED here for the same reason ssr is: zod strips unknown keys, and
  // every save would silently lose them otherwise. A snapshot is a page WITHOUT either stack —
  // entries never nest.
  const pageDoc = pageBody.extend({
    history: z.array(z.object({ action: pageAction, before: pageBody })).max(PAGE_HISTORY_LIMIT).optional(),
    redo: z.array(z.object({ action: pageAction, after: pageBody })).max(PAGE_HISTORY_LIMIT).optional(),
  });

  const prefabDoc = z.object({
    root: treeNode,
    attributes: z.record(z.string(), z.unknown()).optional(),
    devOnly: z.boolean().optional(),
  });

  const meta = z.object({
    live: z.number().int().positive().nullable(),
    versions: z.record(z.string().regex(/^[1-9][0-9]*$/), revisionStatus),
    type: prefabType.optional(),
  });

  return { canonicalReference, entityName, revision, prefabType, revisionStatus, treeNode, pageDoc, prefabDoc, meta };
}

export type ContentSchemas = ReturnType<typeof createContentSchemas>;
