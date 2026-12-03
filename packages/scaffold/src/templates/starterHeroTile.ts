/** Renders the `hero` tile files for the `starter` project template. */
export class StarterHeroTile {
  static populate(files: Map<string, string>, packageName: string): void {
    files.set('tiles/hero/hero.settings.ts', StarterHeroTile.renderSettings());
    files.set('tiles/hero/hero.component.tsx', StarterHeroTile.renderComponent(packageName));
    files.set('tiles/hero/hero.styles.css', StarterHeroTile.renderStyles());
  }

  private static renderSettings(): string {
    return [
      'import { bindable, settingsOf, z } from \'@mosetta/settings\';',
      '',
      'export interface IHeroSettings {',
      '  readonly heading: string;',
      '  readonly lead: string;',
      '  readonly ctaLabel?: string;',
      '  readonly ctaHref?: string;',
      '}',
      '',
      'export const settings = settingsOf<IHeroSettings>()(z.object({',
      '  heading: bindable(z.string().describe(\'Primary hero headline\')),',
      '  lead: bindable(z.string().describe(\'Supporting paragraph below the headline\')),',
      '  ctaLabel: bindable(z.string().describe(\'Optional button label\')).optional(),',
      '  ctaHref: z.string().describe(\'Optional link target for the call-to-action button\').optional(),',
      '}).describe(\'Full-width hero section with headline, lead text, and optional CTA\'));',
      '',
    ].join('\n');
  }

  private static renderComponent(packageName: string): string {
    return [
      'import { defineComponentSide, useSettings } from \'@mosetta/react\';',
      'import type { IHeroSettings } from \'./hero.settings\';',
      'import \'./hero.styles.css\';',
      '',
      'export default defineComponentSide<IHeroSettings>({',
      '  Component() {',
      '    const { heading, lead, ctaLabel, ctaHref } = useSettings<IHeroSettings>();',
      '    return (',
      '      <header className="hero">',
      '        <h1 className="hero__heading">{heading}</h1>',
      '        <p className="hero__lead">{lead}</p>',
      '        {ctaLabel && ctaHref ? (',
      '          <a className="hero__cta"',
      '             href={ctaHref}>',
      '            {ctaLabel}',
      '          </a>',
      '        ) : null}',
      '      </header>',
      '    );',
      '  },',
      '  bindable: { heading: \'text\', lead: \'text\', ctaLabel: \'text\' },',
      '  defaultSettings() {',
      '    return {',
      `      heading: 'Welcome to ${packageName}',`,
      '      lead: \'Built with portable Mosetta tiles, SSR, and SQLite server actions.\',',
      '      ctaLabel: \'Open Workbench\',',
      '      ctaHref: \'/workbench\',',
      '    };',
      '  },',
      '});',
      '',
    ].join('\n');
  }

  private static renderStyles(): string {
    return [
      '.hero {',
      '  max-width: 48rem;',
      '  margin: 0 auto 2rem;',
      '  padding: 3rem 1.5rem 2rem;',
      '  font-family: system-ui, -apple-system, sans-serif;',
      '  color: #0f172a;',
      '}',
      '',
      '.hero__heading {',
      '  margin: 0 0 0.75rem;',
      '  font-size: 2.25rem;',
      '  line-height: 1.15;',
      '}',
      '',
      '.hero__lead {',
      '  margin: 0 0 1.5rem;',
      '  font-size: 1.125rem;',
      '  color: #475569;',
      '  line-height: 1.6;',
      '}',
      '',
      '.hero__cta {',
      '  display: inline-block;',
      '  padding: 0.625rem 1.25rem;',
      '  border-radius: 0.5rem;',
      '  background: #0f172a;',
      '  color: #ffffff;',
      '  text-decoration: none;',
      '  font-weight: 500;',
      '}',
      '',
    ].join('\n');
  }
}
