import type { ICreateSchema } from '@mosetta/server-action/server';
import { NOTES_MAX } from './projectMemory';

/** Inject the trusted server builder; importing the content DTOs loads no validation runtime. */
export function createProjectMemorySchemas(z: ICreateSchema['builder']) {
  const targetSchema = z.object({ resourceId: z.string().min(1).max(512), incarnation: z.string().min(1).max(512), accessVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
  const scopeSchema = z.string().min(1).max(200);
  const textSchema = z.string().max(NOTES_MAX);
  const kindSchema = z.enum(['notes', 'resource', 'journal']);
  const linkSchema = z.discriminatedUnion('kind', [z.object({ kind: z.literal('web'), url: z.string().url().max(2048) }).strict(),
    z.object({ kind: z.literal('github'), fullName: z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/).max(200), installationId: z.number().int().positive() }).strict()]);
  const projectMemorySchemas = {
    readNotes: z.object({}).strict(), createNotes: z.object({ scopeId: scopeSchema, text: textSchema }).strict(),
    saveNotes: z.object({ target: targetSchema, text: textSchema, rev: z.number().int().positive(), byAssistant: z.boolean().optional() }).strict(),
    editNotes: z.object({ target: targetSchema, rev: z.number().int().positive().optional(), text: textSchema.optional(), append: textSchema.optional(),
      edits: z.array(z.object({ old: z.string().min(1).max(NOTES_MAX), new: textSchema }).strict()).min(1).max(50).optional() }).strict(),
    listResources: z.object({}).strict(), linkResource: z.object({ scopeId: scopeSchema, link: linkSchema }).strict(),
    unlinkResource: z.object({ target: targetSchema }).strict(), readJournal: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict(),
    addJournal: z.object({ scopeId: scopeSchema, source: z.enum(['assistant', 'editor']), action: z.string().min(1).max(100), summary: z.string().min(1).max(2000) }).strict(),
    move: z.object({ kind: kindSchema, target: targetSchema, scopeId: scopeSchema }).strict(), delete: z.object({ kind: kindSchema, target: targetSchema }).strict(),
  };
  const projectMemoryCommandSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('readNotes'), input: projectMemorySchemas.readNotes }).strict(),
    z.object({ action: z.literal('createNotes'), input: projectMemorySchemas.createNotes }).strict(),
    z.object({ action: z.literal('saveNotes'), input: projectMemorySchemas.saveNotes }).strict(),
    z.object({ action: z.literal('editNotes'), input: projectMemorySchemas.editNotes }).strict(),
    z.object({ action: z.literal('listResources'), input: projectMemorySchemas.listResources }).strict(),
    z.object({ action: z.literal('linkResource'), input: projectMemorySchemas.linkResource }).strict(),
    z.object({ action: z.literal('unlinkResource'), input: projectMemorySchemas.unlinkResource }).strict(),
    z.object({ action: z.literal('readJournal'), input: projectMemorySchemas.readJournal }).strict(),
    z.object({ action: z.literal('addJournal'), input: projectMemorySchemas.addJournal }).strict(),
    z.object({ action: z.literal('move'), input: projectMemorySchemas.move }).strict(),
    z.object({ action: z.literal('delete'), input: projectMemorySchemas.delete }).strict(),
  ]);
  const notesSchema = z.object({ text: textSchema, at: z.string().nullable(), by: z.string().nullable() }).strict();
  const resourceSchema = z.object({ link: linkSchema, title: z.string(), href: z.string(), addedBy: z.object({ via: z.string(), login: z.string() }).strict(), addedAt: z.string() }).strict();
  const journalSchema = z.object({ at: z.string(), by: z.object({ via: z.string(), login: z.string() }).strict(), source: z.enum(['assistant', 'editor']), action: z.string(), summary: z.string() }).strict();

  return { inputs: projectMemorySchemas, command: projectMemoryCommandSchema, notes: notesSchema, resource: resourceSchema, journal: journalSchema };
}
