// Zod schema FACTORIES. Zod is injected (the isolate glue carries
// zod, monoliths stay lean) — this package has zero runtime deps. An action embeds these into its input
// schema via `createSchema({ builder })`, so deep structural validation happens at the RPC boundary.
import type { z as Z } from 'zod';
import {
  CANONICAL_REFERENCE_RE,
  DRAFT_ID_RE,
  ENTITY_NAME_RE,
  IBlueprintNodeDoc,
  PAGE_HISTORY_LIMIT,
} from './model';

export function createContentSchemas(z: typeof Z) {
  const canonicalReference = z.string().regex(
    CANONICAL_REFERENCE_RE,
    'expected a canonical module reference (_ns_<ns>_t_<type>_n_<name>_v_<version>)',
  );
  const entityName = z.string().regex(ENTITY_NAME_RE, 'expected a lowerCamel alphanumeric entity name');
  const revision = z.number().int().positive();
  const draftId = z.string().regex(DRAFT_ID_RE, 'expected a draft id (lowercase alphanumeric/hyphen)');
  const prefabType = z.enum(['page', 'unit']);
  // what an editing action is about: a page, or a prefab (edited in a page's shape)
  const contentKind = z.enum(['pages', 'prefabs']);
  const revisionStatus = z.enum(['published', 'archived']);
  const settings = z.record(z.string(), z.unknown());

  // the working fields a DRAFT carries on top of its content (publish strips them); declared on
  // the doc schemas for the same reason history is — zod strips unknown keys on save otherwise
  const draftFields = {
    seq: z.number().int().positive().optional(),
    createdAt: z.string().optional(),
    baseRev: z.number().int().positive().optional(),
    title: z.string().max(200).optional(),
  };

  const treeNode: Z.ZodType<IBlueprintNodeDoc> = z.lazy(() => z.object({
    id: z.string().min(1),
    reference: canonicalReference,
    children: z.array(treeNode),
    slot: z.string().min(1).optional(),
    settings: settings.optional(),
    // effective-ssr flag (SSR epic stage 4) — zod strips unknown keys, so the field MUST be
    // declared or every save silently loses it
    ssr: z.boolean().optional(),
    // a provider that links new blocks' fields of its type at once (the editor's, see the model)
    autoBind: z.boolean().optional(),
  }));

  // what a page says about itself (head tags, list entries): declared so a save keeps it
  const metaWords = {
    title: z.string().max(300).optional(),
    description: z.string().max(1000).optional(),
  };
  const pageMeta = z.object({
    ...metaWords,
    image: z.string().max(2000).optional(),
    // the page's own icon — else the site's
    icon: z.string().max(2000).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD').optional(),
    noindex: z.boolean().optional(),
    category: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, 'category: lowercase letters, digits, - and _').optional(),
    i18n: z.record(z.string().regex(/^[a-z]{2}(-[a-z]{2})?$/, 'a language code'), z.object(metaWords)).optional(),
  });

  // a prefab's open field: which block's which setting an instance sets, and what its form says
  const prefabField = z.object({
    node: z.string().min(1).max(200),
    setting: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, 'a setting name'),
    label: z.string().min(1).max(100),
  });
  const prefabFields = z.array(prefabField).max(50);

  // an address of the site (endpoints.ts): a handler of the root's server module, or one of its actions
  const word = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'named by a word');
  const endpoint = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('handler'), handler: word }),
    z.object({ kind: z.literal('action'), action: word }),
  ]);

  const pageBody = z.object({
    id: z.string().min(1),
    reference: canonicalReference,
    pattern: z.string().regex(/^\//, 'route pattern must start with /'),
    endpoint: endpoint.optional(),
    meta: pageMeta.optional(),
    fallback: canonicalReference.optional(),
    devOnly: z.boolean().optional(),
    settings: settings.optional(),
    children: z.array(treeNode),
    ssr: z.boolean().optional(),
    // a prefab opened in the editor travels in a page's shape, its open fields along
    fields: prefabFields.optional(),
    // a page draft's blocks from drafts of the site's palettes (preview.ts rules)
    previewOverride: z.string().max(2048).optional(),
  });

  const pageAction = z.object({
    type: z.enum(['insert', 'remove', 'settings', 'ssr', 'paste', 'cut', 'move']),
    nodeId: z.string().min(1),
    reference: canonicalReference.optional(),
  });

  // history, redo and the draft fields are DECLARED here for the same reason ssr is: zod strips
  // unknown keys, and every save would silently lose them otherwise. A snapshot is a page WITHOUT
  // either stack — entries never nest. The page snapshot inside an entry may carry draft fields
  // (they ride along in the working doc), hence `pageBody.extend(draftFields)` there.
  const pageSnapshot = pageBody.extend(draftFields);
  const pageDoc = pageSnapshot.extend({
    history: z.array(z.object({ action: pageAction, before: pageSnapshot })).max(PAGE_HISTORY_LIMIT).optional(),
    redo: z.array(z.object({ action: pageAction, after: pageSnapshot })).max(PAGE_HISTORY_LIMIT).optional(),
  });

  const prefabDoc = z.object({
    root: treeNode,
    fields: prefabFields.optional(),
    attributes: z.record(z.string(), z.unknown()).optional(),
    devOnly: z.boolean().optional(),
    ...draftFields,
    history: pageDoc.shape.history,
    redo: pageDoc.shape.redo,
  });

  const meta = z.object({
    scopeId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/),
    accessVersion: z.number().int().positive(),
    live: z.number().int().positive().nullable(),
    versions: z.record(z.string().regex(/^[1-9][0-9]*$/), revisionStatus),
    names: z.record(z.string().regex(/^[1-9][0-9]*$/), z.string().max(80)).optional(),
    type: prefabType.optional(),
    locked: z.boolean().optional(),
    endpoint: z.enum(['handler', 'action']).optional(),
  });

  return { canonicalReference, entityName, revision, draftId, prefabType, contentKind, revisionStatus, treeNode, pageDoc, prefabDoc, meta };
}

export type ContentSchemas = ReturnType<typeof createContentSchemas>;
