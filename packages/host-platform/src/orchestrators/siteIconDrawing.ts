import { cleanSvg } from '@mosetta/content/siteIcon';
import type { IModelKeys } from '@mosetta/models';
import type { IRootSiteIconBrief } from '../authorities/siteIcon/siteIconExecutor';
import { iconPrompt } from '../platform/icons';

/** Construct in Root from private settings. The palette receives only the minimal icon result. */
export class RootSiteIconDrawing {
  constructor(private readonly model: { readonly keys: IModelKeys; readonly model: string }) {}

  async draw(brief: IRootSiteIconBrief, physicalFetch: typeof fetch): Promise<string | null> {
    const { generateText, languageModelOf } = await import('@mosetta/models/client');
    const { text } = await generateText({ model: languageModelOf(this.model.keys, this.model.model, physicalFetch),
      instructions: 'Draw a favicon as SVG alone. Use a viewBox of 0 0 64 64, a few bold shapes, at most three colours. No text, scripts, images, links, fonts or external references.',
      messages: [{ role: 'user', content: iconPrompt(brief) }], maxOutputTokens: 4000, maxRetries: 0,
      abortSignal: AbortSignal.timeout(60000) });
    return cleanSvg(/<svg[\s\S]*<\/svg>/i.exec(text)?.[0] ?? '');
  }
}
