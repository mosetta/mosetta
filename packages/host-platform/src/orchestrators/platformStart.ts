import { IdentityError } from '@mosetta/identity';
import { providerOf, RECORDING_MAX, transcriberOfSettings } from '@mosetta/models';
import type { ITranscriber } from '@mosetta/models';
import type { IPlatformStartSchemas, TPlatformStartCommand, TPlatformStartInput } from '@mosetta/server-action/server';
import { firstScreen, photographerOfSettings, scoutSite, siteAddress } from '@mosetta/web-scout';
import type { IPagePhotographer, IScoutFacts } from '@mosetta/web-scout';
import type { PlatformActor } from '../authorities/platform/platformActor';
import { nextQuestion, readWish } from '../platform/interview';
import type { IInterviewModel } from '../platform/interview';
import { onboardingPlan } from '../platform/onboardingPlan';
import { planOf } from '../platform/onboardingPlanSchema';
import { defaultFastModelOf, logTelemetry, safeErrorOf } from '../platform/telemetry';

/** Infrastructure-specific media adapters injected by the host entry (e.g. Cloudflare REST or local browsers/STT). */
export interface IPlatformStartServices {
  readonly photographer?: (setting: (name: string) => Promise<string | null>, transport: typeof fetch) => Promise<IPagePhotographer>;
  readonly transcriber?: (setting: (name: string) => Promise<string | null>, transport: typeof fetch) => Promise<ITranscriber>;
}

/** Provider-neutral default onboarding services resolved from cabinet start settings. */
export const portableStartServices: IPlatformStartServices = {
  photographer: async (setting, transport) => {
    const resolved = await photographerOfSettings(setting, transport);
    if (!resolved) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return resolved;
  },
  transcriber: async (setting, transport) => {
    const resolved = await transcriberOfSettings(setting, transport);
    if (!resolved) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return resolved;
  },
};

const words = (value: string | null | undefined, max: number): string | null => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
const base64 = (bytes: ArrayBuffer): string => {
  const view = new Uint8Array(bytes); let text = '';
  for (let at = 0; at < view.length; at += 0x8000) text += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(text);
};

/** Cabinet business operations hold provider credentials only in Root, never in the palette. */
export class PlatformStart {
  readonly #fetch: typeof fetch;

  readonly #setting: (name: string) => Promise<string | null>;

  constructor(private readonly actor: PlatformActor, private readonly schemas: IPlatformStartSchemas,
    private readonly setting: (name: string) => Promise<string | null>, transport: typeof fetch = fetch,
    private readonly services: IPlatformStartServices = portableStartServices) {
    // Providers call this only after their asynchronous signing/preparation has finished.
    this.#fetch = (input, init) => this.actor.io(() => transport(input, init), true);
    this.#setting = (name) => this.actor.io(() => this.setting(name), true);
  }

  private parse<K extends TPlatformStartCommand>(command: K, input: unknown): TPlatformStartInput<K> {
    const parsed = this.schemas[command].safeParse(input);
    if (!parsed.success) throw new IdentityError('INVALID_REQUEST');
    return parsed.data as TPlatformStartInput<K>;
  }

  private async model(): Promise<IInterviewModel | null> {
    const [openai, anthropic, openrouter, named] = await Promise.all(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'INTERVIEW_MODEL']
      .map((name) => this.#setting(name)));
    return defaultFastModelOf({ openai, anthropic, openrouter }, named);
  }

  async execute(command: TPlatformStartCommand, given: unknown): Promise<unknown> {
    const started = Date.now();
    let chosenModel: string | null = null;
    try {
      await this.actor.identity(true);
      if (command === 'scout') {
        const result = await scoutSite(this.parse(command, given).url, this.#fetch);
        logTelemetry('info', 'platform.start', { command, ok: true, durationMs: Date.now() - started });
        return result;
      }
      if (command === 'look') {
        if (!this.services.photographer) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = this.parse(command, given);
        const shot = await firstScreen(await this.services.photographer(this.#setting, this.#fetch), siteAddress(input.url).toString());
        logTelemetry('info', 'platform.start', { command, ok: true, durationMs: Date.now() - started });
        return { picture: `data:${shot.type};base64,${base64(shot.bytes)}` };
      }
      if (command === 'transcribe') {
        if (!this.services.transcriber) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = this.parse(command, given);
        let bytes: Uint8Array<ArrayBuffer>;
        try {
          bytes = Uint8Array.from(atob(input.audio), (letter) => letter.charCodeAt(0));
        } catch {
          throw new IdentityError('INVALID_REQUEST');
        }
        if (bytes.byteLength > RECORDING_MAX) throw new IdentityError('INVALID_REQUEST');
        const result = await (await this.services.transcriber(this.#setting, this.#fetch)).transcribe(bytes.buffer);
        logTelemetry('info', 'platform.start', { command, ok: true, durationMs: Date.now() - started });
        return result;
      }
      if (command === 'understand') {
        const input = this.parse(command, given); const model = await this.model();
        chosenModel = model?.model ?? null;
        const result = model ? await readWish(model, input.wish.trim().slice(0, 2000), this.#fetch)
          : { language: null, hasSite: null, address: null, section: false, kind: null };
        logTelemetry('info', 'platform.start', { command, ok: true, durationMs: Date.now() - started, model: chosenModel, provider: chosenModel ? providerOf(chosenModel) : null });
        return result;
      }
      if (command === 'nextQuestion') {
        const input = this.parse(command, given); const model = await this.model();
        chosenModel = model?.model ?? null;
        if (!model) {
          logTelemetry('warn', 'platform.start', { command, ok: true, durationMs: Date.now() - started, model: null, skipped: 'no-model-key' });
          return { done: true };
        }
        const result = await nextQuestion(model, { answers: input.answers.map(({ question, answer }) => ({ question, answer })),
          facts: input.facts as unknown as IScoutFacts | null, asked: input.asked,
          language: words(input.language, 40), role: words(input.role, 80) }, this.#fetch);
        logTelemetry('info', 'platform.start', { command, ok: true, durationMs: Date.now() - started, model: model.model, provider: providerOf(model.model), done: result.done });
        return result;
      }
      if (command !== 'plan') throw new IdentityError('INVALID_REQUEST');
      const input = this.parse(command, given); const model = await this.model();
      chosenModel = model?.model ?? null;
      if (!model) {
        logTelemetry('warn', 'platform.start', { command, ok: true, durationMs: Date.now() - started, model: null, skipped: 'no-model-key' });
        return { plan: null };
      }
      const plan = await onboardingPlan(model, { answers: input.answers.map(({ question, answer }) => ({ question, answer })),
        facts: input.facts as unknown as IScoutFacts | null, about: words(input.about, 2000), language: words(input.language, 40),
        role: words(input.role, 80), from: words(input.from, 2048), scope: words(input.scope, 20),
        correction: words(input.correction, 1000), previous: planOf(input.previous) }, this.#fetch);
      logTelemetry('info', 'platform.start', { command, ok: true, durationMs: Date.now() - started, model: model.model, provider: providerOf(model.model), hasPlan: Boolean(plan) });
      return { plan };
    } catch (error) {
      logTelemetry('error', 'platform.start', {
        command,
        ok: false,
        durationMs: Date.now() - started,
        model: chosenModel,
        provider: chosenModel ? providerOf(chosenModel) : null,
        error: safeErrorOf(error),
      });
      throw error;
    }
  }
}
