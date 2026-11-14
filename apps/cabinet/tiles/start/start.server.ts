// MOVING A SITE IN, as the cabinet project's own code: the interview's steps asked of a model with
// the key from this project's secrets, and the new site made with the person's words riding along
// — its record and the template's content (the same provisioning the plain new site takes), the
// repository and the old address linked to it, its first notes, the task waiting in its content for
// its workbench, and its icon: the old site's favicon copied in, else one drawn. The words are the
// platform's (@mosetta/cloudflare: interview, onboardingPlan, scout, onboarding, notes, icons).
//
// A look at the old site (Browser Rendering) and the person's words said aloud (Whisper on Workers
// AI) are Cloudflare's services reached over its REST API with the account's token, as any program
// outside Cloudflare reaches them (@mosetta/cloudflare/cloudflareRest).
//
// Secrets (scope /cabinet): ANTHROPIC_API_KEY (or OPENROUTER_API_KEY for a model named with a
// slash), PLATFORM_PROVIDERS, CLOUDFLARE_API_TOKEN (Browser Rendering: Edit, Workers AI: Read);
// settings CLOUDFLARE_ACCOUNT_ID, INTERVIEW_MODEL (default claude-haiku-5-5), ICON_MODEL (default
// claude-sonnet-5-5).
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ICreateSchema,
  REQUEST_TOKEN,
  SECRETS_TOKEN,
  ServerAction,
} from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import type { IDatabase, ISecrets, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { SqlGithubInstallations } from '@mosetta/tenancy';
import type { IPerson } from '@mosetta/tenancy';
import { hostOf } from '@mosetta/cloudflare/provisioning';
import { nextQuestion, readWish } from '@mosetta/cloudflare/interview';
import type { IInterviewModel } from '@mosetta/cloudflare/interview';
import { onboardingPlan, planOf } from '@mosetta/cloudflare/onboardingPlan';
import { scoutSite, siteAddress } from '@mosetta/cloudflare/scout';
import { aiOverRest, browserOverRest } from '@mosetta/cloudflare/cloudflareRest';
import type { ICloudflareRest } from '@mosetta/cloudflare/cloudflareRest';
import { firstScreen } from '@mosetta/cloudflare/screenshots';
import { RECORDING_MAX, WorkersAiTranscriber } from '@mosetta/cloudflare/transcriber';
import type { IScoutFacts } from '@mosetta/cloudflare/scout';
import { fetchedIcon, svgIcon } from '@mosetta/content/siteIcon';
import type { TSiteIconPicture } from '@mosetta/content/siteIcon';
import { siteIconOver } from '../site/siteIconStore';
import { NO_PROVISIONING, provisioningOf } from '../projects/platformProvisioning';
import { moveIn } from './moveInLogic';
import { lookToken, moveInToken, nextQuestionToken, planToken, scoutToken, transcribeToken, understandToken } from './startCommon';
import type { IInterviewAsk, IPlanAskInput, TMoveIn, TNext } from './startCommon';
import type { IFacts, IPlan, IWishRead } from './interview';

const INTERVIEW_MODEL = 'claude-haiku-5-5';
const ICON_MODEL = 'claude-sonnet-5-5';
/** how long the person's "build it" waits for an icon to be drawn — past that the site goes without */
const ICON_WAIT_MS = 20_000;

const personOf = (caller: ICaller | null): IPerson | null => (typeof caller?.id === 'string' && caller.id.length > 0 && typeof caller.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0
  ? { id: caller.id, via: caller.via, login: caller.login }
  : null);

const signedIn = ({ caller }: { readonly caller: ICaller | null }): boolean => personOf(caller) !== null;

/** the model this project's secrets reach — null: no key for it */
async function modelOf(secrets: ISecrets, setting: string, fallback: string): Promise<IInterviewModel | null> {
  const [anthropic, openrouter, named] = await Promise.all([secrets.get('ANTHROPIC_API_KEY'), secrets.get('OPENROUTER_API_KEY'), secrets.get(setting)]);
  const keys = { anthropic: anthropic?.trim() || null, openrouter: openrouter?.trim() || null };
  const model = named?.trim() || fallback;
  return keys[model.includes('/') ? 'openrouter' : 'anthropic'] ? { keys, model } : null;
}

/** Cloudflare's REST API as this project's secrets reach it — null: no token or no account here */
async function cloudflareOf(secrets: ISecrets): Promise<ICloudflareRest | null> {
  const [token, accountId] = await Promise.all([secrets.get('CLOUDFLARE_API_TOKEN'), secrets.get('CLOUDFLARE_ACCOUNT_ID')]);
  return token?.trim() && accountId?.trim() ? { token: token.trim(), accountId: accountId.trim() } : null;
}

const base64Of = (bytes: ArrayBuffer): string => {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(binary);
};

const words = (value: string | null | undefined, max: number): string | null => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

// the shapes the page sends — checked loosely here, the platform's words check the rest
const answersSchema = (builder: ICreateSchema['builder']) => builder.array(builder.object({ question: builder.string().max(2000), answer: builder.string().max(4000) }).passthrough()).max(40);
const factsSchema = (builder: ICreateSchema['builder']) => builder.custom<IFacts | null>((value) => value === null || (typeof value === 'object' && !Array.isArray(value)), 'facts: an object, or null');

const factsOf = (facts: IFacts | null): IScoutFacts | null => facts as unknown as IScoutFacts | null;
const pairsOf = (answers: IInterviewAsk['answers']) => answers.map(({ question, answer }) => ({ question, answer }));

@DiServerAction(scoutToken, { description: 'What a site tells of itself: its title, pages, platform, fonts and colours' })
class ScoutAction extends ServerAction<{ url: string }, IFacts> {
  authorize(access: IServerActionAccess<{ url: string }>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ url: builder.string().min(1).max(2048) });
  }

  async action({ input }: IServerActionPayload<{ url: string }>): Promise<IFacts> {
    return await scoutSite(input.url);
  }
}

@DiServerAction(lookToken, { description: 'The first screen of a site, small — a picture to show the person' })
class LookAction extends ServerAction<{ url: string }, { picture: string }> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
    super();
  }

  authorize(access: IServerActionAccess<{ url: string }>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ url: builder.string().min(1).max(2048) });
  }

  async action({ input }: IServerActionPayload<{ url: string }>): Promise<{ picture: string }> {
    const rest = await cloudflareOf(this.secrets);
    if (!rest) throw new Error('this project keeps no CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID — no browser here');
    const shot = await firstScreen(browserOverRest(rest), siteAddress(input.url).toString());
    return { picture: `data:${shot.type};base64,${base64Of(shot.bytes)}` };
  }
}

@DiServerAction(transcribeToken, { description: 'The person\'s words said aloud, written out — the language found by the model' })
class TranscribeAction extends ServerAction<{ audio: string }, { text: string; language: string | null }> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
    super();
  }

  authorize(access: IServerActionAccess<{ audio: string }>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    // a recording up to RECORDING_MAX bytes, base64 — a third longer
    return builder.object({ audio: builder.string().min(1).max(Math.ceil(RECORDING_MAX / 3) * 4) });
  }

  async action({ input }: IServerActionPayload<{ audio: string }>): Promise<{ text: string; language: string | null }> {
    const rest = await cloudflareOf(this.secrets);
    if (!rest) throw new Error('this project keeps no CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID — no speech model here');
    const bytes = Uint8Array.from(atob(input.audio), (c) => c.charCodeAt(0));
    return new WorkersAiTranscriber(aiOverRest(rest)).transcribe(bytes.buffer);
  }
}

@DiServerAction(nextQuestionToken, { description: 'The interview\'s next question, asked of the model — or done' })
class NextQuestionAction extends ServerAction<IInterviewAsk, TNext> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
    super();
  }

  authorize(access: IServerActionAccess<IInterviewAsk>) {
    return signedIn(access);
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
    const model = await modelOf(this.secrets, 'INTERVIEW_MODEL', INTERVIEW_MODEL);
    if (!model) return { done: true };
    return await nextQuestion(model, { answers: pairsOf(input.answers), facts: factsOf(input.facts), asked: input.asked, language: words(input.language, 40), role: words(input.role, 80) });
  }
}

@DiServerAction(understandToken, { description: 'What the person\'s wish already says: their language, their site, what kind' })
class UnderstandAction extends ServerAction<{ wish: string }, IWishRead> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
    super();
  }

  authorize(access: IServerActionAccess<{ wish: string }>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ wish: builder.string().min(1).max(4000) });
  }

  async action({ input }: IServerActionPayload<{ wish: string }>): Promise<IWishRead> {
    const model = await modelOf(this.secrets, 'INTERVIEW_MODEL', INTERVIEW_MODEL);
    if (!model) return { language: null, hasSite: null, address: null, section: false, kind: null };
    return readWish(model, input.wish.trim().slice(0, 2000));
  }
}

@DiServerAction(planToken, { description: 'The plan of the first version — what is built now and what waits — drawn by the model' })
class PlanAction extends ServerAction<IPlanAskInput, { plan: IPlan | null }> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
    super();
  }

  authorize(access: IServerActionAccess<IPlanAskInput>) {
    return signedIn(access);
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
    const model = await modelOf(this.secrets, 'INTERVIEW_MODEL', INTERVIEW_MODEL);
    if (!model) return { plan: null };
    const plan = await onboardingPlan(model, {
      answers: pairsOf(input.answers),
      facts: factsOf(input.facts),
      about: words(input.about, 2000),
      language: words(input.language, 40),
      role: words(input.role, 80),
      from: words(input.from, 2048),
      scope: words(input.scope, 20),
      correction: words(input.correction, 1000),
      previous: planOf(input.previous),
    });
    return { plan: plan as unknown as IPlan | null };
  }
}

@DiServerAction(moveInToken, { description: 'A new site of the signed-in person with what the interview gathered: its notes, the task for its workbench, its icon' })
class MoveInAction extends ServerAction<{ subdomain: string; onboarding: Record<string, unknown> }, TMoveIn> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ subdomain: string; onboarding: Record<string, unknown> }>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ subdomain: builder.string().min(1).max(64), onboarding: builder.record(builder.string(), builder.unknown()) });
  }

  async action({ input }: IServerActionPayload<{ subdomain: string; onboarding: Record<string, unknown> }>): Promise<TMoveIn> {
    const person = personOf(this.caller);
    if (!person) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'nobody is signed in' };
    const held = await provisioningOf(this.db, this.secrets, this.request);
    if (!held) return { ok: false, code: 'NO_PROVISIONING', message: NO_PROVISIONING };
    const { p } = held;
    return moveIn({
      p,
      installations: new SqlGithubInstallations(this.db),
      // its icon: the old site's favicon copied in, else one drawn — the person waits for it a while at most
      icon: async (project, brief) => {
        const icon = siteIconOver(p.contentOf(project), `https://${hostOf(project, p)}`, await modelOf(this.secrets, 'ICON_MODEL', ICON_MODEL));
        const work = async (): Promise<void> => {
          let picture: TSiteIconPicture | null = brief.url ? await fetchedIcon(brief.url).catch(() => null) : null;
          if (!picture) {
            const svg = await icon.draw({ name: project.subdomain, about: brief.about, colors: brief.colors });
            picture = svg ? svgIcon(svg) : null;
          }
          if (picture) await icon.keep(picture);
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([work(), new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ICON_WAIT_MS);
        })]);
        clearTimeout(timer);
      },
    }, person, input.subdomain, input.onboarding);
  }
}

export default defineServerSide({ services: [ScoutAction, LookAction, TranscribeAction, NextQuestionAction, UnderstandAction, PlanAction, MoveInAction] });
