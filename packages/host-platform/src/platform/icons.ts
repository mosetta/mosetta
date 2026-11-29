// AN ICON DRAWN BY A MODEL — for the code that holds a model's key: the cabinet when a site is made,
// the assistant a site takes when its person asks for one. What a site's icon is, how it is kept and
// served is the site's own (`@mosetta/content/siteIcon`): what is drawn here is set there as any
// SVG. A brief of the site, an angle picked for each drawing, the SVG made safe — or nothing.
import { cleanSvg, SVG_MAX } from '@mosetta/content/siteIcon';
import { ModelCatalog } from '@mosetta/models';
import type { IModelKeys } from '@mosetta/models';

/** what a model is told to draw from */
export interface IIconBrief {
  readonly name: string;
  /** what the site is — its notes, its description */
  readonly about?: string | null;
  /** its colours, most used first */
  readonly colors?: readonly string[];
  /** the icon it has now, as SVG — a new one is drawn away from it */
  readonly previous?: string | null;
}

/**
 * The ways into an icon, one picked at random for each drawing: given the same words about a site
 * a model draws the same obvious thing every time (a sticker shop for developers — a sheet with
 * code brackets, again and again); an angle of its own gives each drawing another idea.
 */
export const ICON_ANGLES: readonly string[] = [
  'the first letter of its name as a bold, characterful monogram',
  'one object that stands for what it offers, drawn very simply',
  'an abstract geometric mark built from its colours',
  'a symbol of the people it is for',
  'a friendly mascot-like figure reduced to a few shapes',
  'a badge or seal with one simple sign in it',
];

const pickedAngle = (random: () => number): string => ICON_ANGLES[Math.floor(random() * ICON_ANGLES.length) % ICON_ANGLES.length];

const DRAW = 'You draw website icons (favicons) as SVG. Answer with the SVG alone — no words, no code fence. '
  + 'A viewBox of 0 0 64 64; a few bold shapes that read at 16 pixels — a mark or one letter, never words; at most three colours; '
  + 'a rounded square or circle behind the mark unless the mark fills the box. Shapes only: no text elements, no images, no links, no scripts, no filters, no fonts.';

/** what the model is asked to draw: the site, an angle into it, and the icon to draw away from */
export function iconPrompt(brief: IIconBrief, random: () => number = Math.random): string {
  return [
    `The site: ${brief.name}.`,
    brief.about ? `What it is: ${brief.about.slice(0, 1500)}` : '',
    brief.colors?.length ? `Its colours, most used first: ${brief.colors.slice(0, 4).join(', ')}.` : '',
    `This time take this angle: ${pickedAngle(random)}.`,
    brief.previous ? `Its icon now is below. Draw a clearly different one — another mark and another shape, not a variation of it:\n${brief.previous.slice(0, SVG_MAX)}` : '',
  ].filter(Boolean).join('\n');
}

/** an icon drawn by a model — null when it drew nothing an icon may be */
export async function drawIcon(model: { readonly keys: IModelKeys; readonly model: string }, brief: IIconBrief): Promise<string | null> {
  const { generateText, ModelClientFactory } = await import('@mosetta/models/client');
  const about = iconPrompt(brief);
  for (let attempt = 0; attempt < 2; attempt++) {
    const provider = ModelCatalog.providerOf(model.model);
    const { text } = await generateText({
      model: ModelClientFactory.create({ keys: model.keys, model: model.model }),
      instructions: DRAW,
      messages: [{ role: 'user', content: attempt === 0 ? about : `${about}\n\nThe last one held something an icon may not: shapes only this time.` }],
      maxOutputTokens: 4000,
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(60_000),
      ...(provider === 'anthropic'
        ? { providerOptions: { anthropic: { effort: 'low' } } }
        : provider === 'openai'
          ? { providerOptions: { openai: { store: false, reasoningEffort: 'low' } } }
          : {}),
    });
    const svg = cleanSvg(/<svg[\s\S]*<\/svg>/i.exec(text)?.[0] ?? '');
    if (svg) return svg;
  }
  return null;
}
