import { cleanSvg } from '@mosetta/content/siteIcon';
import { ModelCatalog } from '@mosetta/models';
import type { IModelKeys } from '@mosetta/models';
import type { IRootSiteIconBrief } from '../authorities/siteIcon/siteIconExecutor';
import { iconPrompt } from '../platform/icons';

export const DEFAULT_SITE_ICON_TIMEOUT_MS = 8_000;

/** Construct in Root from private settings. The palette receives only the minimal icon result. */
export class RootSiteIconDrawing {
  constructor(private readonly model: { readonly keys: IModelKeys; readonly model: string }, private readonly timeoutMs = DEFAULT_SITE_ICON_TIMEOUT_MS) {}

  async draw(brief: IRootSiteIconBrief, physicalFetch: typeof fetch): Promise<string | null> {
    const { generateText, ModelClientFactory } = await import('@mosetta/models/client');
    const provider = ModelCatalog.providerOf(this.model.model);
    const { text } = await generateText({
      model: ModelClientFactory.create({ keys: this.model.keys, model: this.model.model, fetchImpl: physicalFetch }),
      instructions: 'Draw a favicon as SVG alone. Use a viewBox of 0 0 64 64, a few bold shapes, at most three colours. No text, scripts, images, links, fonts or external references.',
      messages: [{ role: 'user', content: iconPrompt(brief) }],
      maxOutputTokens: 4000,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(this.timeoutMs),
      ...(provider === 'anthropic'
        ? { providerOptions: { anthropic: { effort: 'low' } } }
        : provider === 'openai'
          ? { providerOptions: { openai: { store: false, reasoningEffort: 'low' } } }
          : {}),
    });
    return cleanSvg(/<svg[\s\S]*<\/svg>/i.exec(text)?.[0] ?? '');
  }
}
