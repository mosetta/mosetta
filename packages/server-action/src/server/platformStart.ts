import type { ICreateSchema } from './server';

export type TPlatformStartCommand = 'scout' | 'look' | 'transcribe' | 'nextQuestion' | 'understand' | 'plan';

/** Shared wire validation; nested interview facts contain content, never an authority selector. */
export function createPlatformStartSchemas(builder: ICreateSchema['builder']) {
  const answers = builder.array(builder.object({ question: builder.string().max(2000), answer: builder.string().max(4000) }).passthrough()).max(40);
  const facts = builder.custom<Record<string, unknown> | null>((value) => value === null || typeof value === 'object' && !Array.isArray(value), 'Facts must be an object or null');
  const fields = { answers, facts, language: builder.string().max(200).nullable(), role: builder.string().max(200).nullable() };
  return {
    scout: builder.object({ url: builder.string().min(1).max(2048) }).strict(),
    look: builder.object({ url: builder.string().min(1).max(2048) }).strict(),
    transcribe: builder.object({ audio: builder.string().min(1).max(Math.ceil(8 * 1024 * 1024 / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict(),
    nextQuestion: builder.object({ ...fields, asked: builder.number().int().min(0).max(100) }).strict(),
    understand: builder.object({ wish: builder.string().min(1).max(4000) }).strict(),
    plan: builder.object({ ...fields, about: builder.string().max(4000), from: builder.string().max(2048).nullable(),
      scope: builder.string().max(40).nullable().optional(), correction: builder.string().max(2000).nullable().optional(),
      previous: builder.custom<Record<string, unknown> | null | undefined>((value) => value === undefined || value === null
        || typeof value === 'object' && !Array.isArray(value), 'The previous plan must be an object').optional() }).strict(),
  };
}
export type IPlatformStartSchemas = ReturnType<typeof createPlatformStartSchemas>;
export type TPlatformStartInput<K extends TPlatformStartCommand> = ReturnType<IPlatformStartSchemas[K]['parse']>;
