// Fixed Root operations keep the primary registry and provider credentials out of palette code.
// The native host binds actual global identity independently of cabinet project membership.
import { Errors } from '@mosetta/core';
import { defineServerSide, DiInject, DiServerAction, PLATFORM_TOKEN, PlatformControlError, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IPlatformOperations, IServerActionPayload } from '@mosetta/server-action/server';
import { lookToken, moveInToken, nextQuestionToken, planToken, scoutToken, transcribeToken, understandToken } from './startCommon';
import type { IInterviewAsk, IPlanAskInput, TMoveIn, TNext } from './startCommon';
import type { IFacts, IPlan, IWishRead } from './interview';

const RECORDING_MAX = 8 * 1024 * 1024;
const portOf = (port: IPlatformOperations | null): IPlatformOperations => {
  if (!port) throw new PlatformControlError('PLATFORM_UNAVAILABLE');
  return port;
};
const answersSchema = (builder: ICreateSchema['builder']) => builder.array(builder.object({ question: builder.string().max(2000), answer: builder.string().max(4000) }).passthrough()).max(40);
const factsSchema = (builder: ICreateSchema['builder']) => builder.custom<IFacts | null>((value) => value === null || typeof value === 'object' && !Array.isArray(value), 'Facts must be an object or null');

@DiServerAction(scoutToken, { description: 'What a site tells of itself: its title, pages, platform, fonts and colours' })
class ScoutAction extends ServerAction<{ url: string }, IFacts> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ url: builder.string().min(1).max(2048) });
  }

  async action({ input }: IServerActionPayload<{ url: string }>): Promise<IFacts> {
    return await portOf(this.platform).start('scout', input) as IFacts;
  }
}

@DiServerAction(lookToken, { description: 'The first screen of a site, small — a picture to show the person' })
class LookAction extends ServerAction<{ url: string }, { picture: string }> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ url: builder.string().min(1).max(2048) });
  }

  async action({ input }: IServerActionPayload<{ url: string }>): Promise<{ picture: string }> {
    return await portOf(this.platform).start('look', input) as { picture: string };
  }
}

@DiServerAction(transcribeToken, { description: 'The person\'s words said aloud, written out — the language found by the model' })
class TranscribeAction extends ServerAction<{ audio: string }, { text: string; language: string | null }> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    // a recording up to RECORDING_MAX bytes, base64 — a third longer
    return builder.object({ audio: builder.string().min(1).max(Math.ceil(RECORDING_MAX / 3) * 4) });
  }

  async action({ input }: IServerActionPayload<{ audio: string }>): Promise<{ text: string; language: string | null }> {
    return await portOf(this.platform).start('transcribe', input) as { text: string; language: string | null };
  }
}

@DiServerAction(nextQuestionToken, { description: 'The interview\'s next question, asked of the model — or done' })
class NextQuestionAction extends ServerAction<IInterviewAsk, TNext> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      answers: answersSchema(builder),
      facts: factsSchema(builder),
      asked: builder.number().int().min(0).max(100),
      language: builder.string().max(200).nullable(),
      role: builder.string().max(200).nullable(),
    });
  }

  async action({ input }: IServerActionPayload<IInterviewAsk>): Promise<TNext> {
    return await portOf(this.platform).start('nextQuestion', { ...input, answers: input.answers.map(({ question, answer }) => ({ question, answer })), facts: input.facts as unknown as Record<string, unknown> | null }) as TNext;
  }
}

@DiServerAction(understandToken, { description: 'What the person\'s wish already says: their language, their site, what kind' })
class UnderstandAction extends ServerAction<{ wish: string }, IWishRead> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ wish: builder.string().min(1).max(4000) });
  }

  async action({ input }: IServerActionPayload<{ wish: string }>): Promise<IWishRead> {
    return await portOf(this.platform).start('understand', input) as IWishRead;
  }
}

@DiServerAction(planToken, { description: 'The plan of the first version — what is built now and what waits — drawn by the model' })
class PlanAction extends ServerAction<IPlanAskInput, { plan: IPlan | null }> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      answers: answersSchema(builder),
      facts: factsSchema(builder),
      about: builder.string().max(4000),
      language: builder.string().max(200).nullable(),
      role: builder.string().max(200).nullable(),
      from: builder.string().max(2048).nullable(),
      scope: builder.string().max(40).nullable().optional(),
      correction: builder.string().max(2000).nullable().optional(),
      previous: builder.custom<IPlan | null | undefined>((value) => value === undefined || value === null || typeof value === 'object', 'previous: the plan, or null').optional(),
    });
  }

  async action({ input }: IServerActionPayload<IPlanAskInput>): Promise<{ plan: IPlan | null }> {
    return await portOf(this.platform).start('plan', { ...input, answers: input.answers.map(({ question, answer }) => ({ question, answer })), facts: input.facts as unknown as Record<string, unknown> | null, previous: input.previous as unknown as Record<string, unknown> | null | undefined }) as { plan: IPlan | null };
  }
}

@DiServerAction(moveInToken, { description: 'A new site of the signed-in person with what the interview gathered: its notes, the task for its workbench, its icon' })
class MoveInAction extends ServerAction<{ requestId: string; subdomain: string; onboarding: Record<string, unknown> }, TMoveIn> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ requestId: builder.string().uuid(), subdomain: builder.string().min(1).max(64), onboarding: builder.record(builder.string(), builder.unknown()) });
  }

  async action({ input }: IServerActionPayload<{ requestId: string; subdomain: string; onboarding: Record<string, unknown> }>): Promise<TMoveIn> {
    try {
      return { ok: true, ...await portOf(this.platform).moveIn(input.requestId, input.subdomain, input.onboarding) };
    } catch (caught) {
      const error = Errors.toError(caught);
      return {
        ok: false,
        code: error instanceof PlatformControlError ? error.code : 'PLATFORM_UNAVAILABLE',
        message: 'The site could not be created.',
      };
    }
  }
}

export default defineServerSide({ services: [ScoutAction, LookAction, TranscribeAction, NextQuestionAction, UnderstandAction, PlanAction, MoveInAction] });
