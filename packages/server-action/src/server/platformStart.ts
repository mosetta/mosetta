import type { ZodType } from 'zod';
import type { ICreateSchema } from './definitions';

export type TPlatformStartCommand = 'scout' | 'look' | 'transcribe' | 'nextQuestion' | 'understand' | 'plan';

export interface IPlatformStartAnswer {
  readonly question: string;
  readonly answer: string;
  readonly [key: string]: unknown;
}

export interface IPlatformStartBaseInput {
  readonly answers: IPlatformStartAnswer[];
  readonly facts: Record<string, unknown> | null;
  readonly language: string | null;
  readonly role: string | null;
}

export interface IPlatformStartSchemas {
  readonly scout: ZodType<{ readonly url: string }>;
  readonly look: ZodType<{ readonly url: string }>;
  readonly transcribe: ZodType<{ readonly audio: string }>;
  readonly nextQuestion: ZodType<IPlatformStartBaseInput & { readonly asked: number }>;
  readonly understand: ZodType<{ readonly wish: string }>;
  readonly plan: ZodType<IPlatformStartBaseInput & {
    readonly about: string;
    readonly from: string | null;
    readonly scope?: string | null;
    readonly correction?: string | null;
    readonly previous?: Record<string, unknown> | null;
  }>;
}

/** Shared wire validation; nested interview facts contain content, never an authority selector. */
export function createPlatformStartSchemas(builder: ICreateSchema['builder']): IPlatformStartSchemas {
  const answers = builder.array(builder.object({ question: builder.string().max(2000), answer: builder.string().max(4000) }).passthrough()).max(40);
  const facts = builder.custom<Record<string, unknown> | null>((value) => value === null || typeof value === 'object' && !Array.isArray(value), 'Facts must be an object or null');
  const fields = { answers, facts, language: builder.string().max(200).nullable(), role: builder.string().max(200).nullable() };
  return {
    scout: builder.object({ url: builder.string().min(1).max(2048) }).strict(),
    look: builder.object({ url: builder.string().min(1).max(2048) }).strict(),
    transcribe: builder.object({ audio: builder.string().min(1).max(Math.ceil(8 * 1024 * 1024 / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict(),
    nextQuestion: builder.object({ ...fields, asked: builder.number().int().min(0).max(100) }).strict(),
    understand: builder.object({ wish: builder.string().min(1).max(4000) }).strict(),
    plan: builder.object({
      ...fields,
      about: builder.string().max(4000),
      from: builder.string().max(2048).nullable(),
      scope: builder.string().max(40).nullable().optional(),
      correction: builder.string().max(2000).nullable().optional(),
      previous: builder.custom<Record<string, unknown> | null | undefined>((value) => value === undefined || value === null
        || typeof value === 'object' && !Array.isArray(value), 'The previous plan must be an object').optional(),
    }).strict(),
  };
}

export type TPlatformStartInput<K extends TPlatformStartCommand> = ReturnType<IPlatformStartSchemas[K]['parse']>;
