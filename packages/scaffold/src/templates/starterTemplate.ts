import { ScaffoldNames } from '../validation';
import { ProjectBaseTemplates } from './projectBaseTemplates';
import type { IProjectTemplateContext } from './projectBaseTemplates';
import { StarterCounterTile } from './starterCounterTile';
import { StarterHeroTile } from './starterHeroTile';

/** Populates the `starter` project template (hero section, SQLite-backed counter tile, and home page). */
export class StarterProjectTemplate {
  static populate(files: Map<string, string>, context: IProjectTemplateContext): void {
    const { brand, version } = context;
    StarterHeroTile.populate(files, brand);
    StarterCounterTile.populate(files);
    files.set('pages/home/page.json', ProjectBaseTemplates.pageMetaJson());
    files.set('pages/home/versions/1.json', StarterProjectTemplate.renderHomePage(brand, version));
  }

  private static renderHomePage(brand: string, version: string): string {
    return ProjectBaseTemplates.pageDocumentJson({
      id: 'home',
      brand,
      version,
      pattern: '/',
      children: [
        {
          id: 'hero-1',
          reference: ScaffoldNames.formatTileReference({ brand, type: 'component', name: 'hero', version }),
          settings: {
            heading: `Welcome to ${brand}`,
            lead: 'Built with portable Mosetta tiles, SSR, and SQLite server actions.',
            ctaLabel: 'Open Workbench',
            ctaHref: '/workbench',
          },
          children: [],
        },
        {
          id: 'counter-1',
          reference: ScaffoldNames.formatTileReference({ brand, type: 'component', name: 'counter', version }),
          settings: {
            label: 'Clicks',
            counterKey: 'home',
          },
          children: [],
        },
      ],
    });
  }
}
