// Zod schema FACTORIES. Zod is injected (the isolate glue carries zod, monoliths stay lean).
import { routePatternIssue } from '@mosetta/core/internal';
import type { z as Z } from 'zod';
import {
  CANONICAL_REFERENCE_RE,
  DRAFT_ID_RE,
  ENTITY_NAME_RE,
  PAGE_HISTORY_LIMIT,
} from './model';
import type {
  IBlueprintNodeDoc,
  IContentMeta,
  IPageDoc,
  IPrefabDoc,
  TContentKind,
  TPrefabType,
  TRevisionStatus,
} from './model';

export interface IContentSchemas {
  readonly canonicalReference: Z.ZodString;
  readonly entityName: Z.ZodString;
  readonly revision: Z.ZodNumber;
  readonly draftId: Z.ZodString;
  readonly prefabType: Z.ZodType<TPrefabType>;
  readonly contentKind: Z.ZodType<TContentKind>;
  readonly revisionStatus: Z.ZodType<TRevisionStatus>;
  readonly treeNode: Z.ZodType<IBlueprintNodeDoc>;
  readonly pageDoc: Z.ZodType<IPageDoc>;
  readonly prefabDoc: Z.ZodType<IPrefabDoc>;
  readonly meta: Z.ZodType<IContentMeta>;
}

export type TContentSchemas = IContentSchemas;

function createPageMetaSchema(z: typeof Z): Z.ZodTypeAny {
  const metaWords = {
    title: z.string().max(300).optional(),
    description: z.string().max(1000).optional(),
  };
  return z.object({
    ...metaWords,
    image: z.string().max(2000).optional(),
    icon: z.string().max(2000).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD').optional(),
    noindex: z.boolean().optional(),
    category: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, 'category: lowercase letters, digits, - and _').optional(),
    i18n: z.record(z.string().regex(/^[a-z]{2}(-[a-z]{2})?$/, 'a language code'), z.object(metaWords)).optional(),
  });
}

function createDraftFields(z: typeof Z): {
  readonly seq: Z.ZodOptional<Z.ZodNumber>;
  readonly createdAt: Z.ZodOptional<Z.ZodString>;
  readonly baseRev: Z.ZodOptional<Z.ZodNumber>;
  readonly title: Z.ZodOptional<Z.ZodString>;
} {
  return {
    seq: z.number().int().positive().optional(),
    createdAt: z.string().optional(),
    baseRev: z.number().int().positive().optional(),
    title: z.string().max(200).optional(),
  };
}

export function createContentSchemas(z: typeof Z): TContentSchemas {
  const canonicalReference = z.string().regex(
    CANONICAL_REFERENCE_RE,
    'expected a canonical module reference (<pkg>@<ver>/<tile>(/<facet>))',
  );
  const entityName = z.string().regex(ENTITY_NAME_RE, 'expected a lowerCamel alphanumeric entity name');
  const revision = z.number().int().positive();
  const draftId = z.string().regex(DRAFT_ID_RE, 'expected a draft id (lowercase alphanumeric/hyphen)');
  const prefabType = z.enum(['page', 'unit']);
  const contentKind = z.enum(['pages', 'prefabs']);
  const revisionStatus = z.enum(['published', 'archived']);
  const settings = z.record(z.string(), z.unknown());
  const draftFields = createDraftFields(z);

  const treeNode: Z.ZodType<IBlueprintNodeDoc> = z.lazy(() => z.object({
    id: z.string().min(1),
    reference: canonicalReference,
    children: z.array(treeNode),
    slot: z.string().min(1).optional(),
    settings: settings.optional(),
    ssr: z.boolean().optional(),
    autoBind: z.boolean().optional(),
  }));

  const prefabField = z.object({
    node: z.string().min(1).max(200),
    setting: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, 'a setting name'),
    label: z.string().min(1).max(100),
  });
  const prefabFields = z.array(prefabField).max(50);

  const word = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'named by a word');
  const endpoint = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('handler'), handler: word }),
    z.object({ kind: z.literal('action'), action: word }),
  ]);

  const pageBody = z.object({
    id: z.string().min(1),
    reference: canonicalReference,
    pattern: z.string().superRefine((value, ctx) => {
      const issue = routePatternIssue(value);
      if (issue) ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue });
    }),
    endpoint: endpoint.optional(),
    meta: createPageMetaSchema(z).optional(),
    fallback: canonicalReference.optional(),
    devOnly: z.boolean().optional(),
    private: z.boolean().optional(),
    settings: settings.optional(),
    children: z.array(treeNode),
    ssr: z.boolean().optional(),
    fields: prefabFields.optional(),
    previewOverride: z.string().max(2048).optional(),
  });

  const pageAction = z.object({
    type: z.enum(['insert', 'remove', 'settings', 'ssr', 'paste', 'cut', 'move']),
    nodeId: z.string().min(1),
    reference: canonicalReference.optional(),
  });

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
