import { ScaffoldNames } from '../validation';
import { ProjectBaseTemplates } from './projectBaseTemplates';
import type { IProjectTemplateContext } from './projectBaseTemplates';
import { ProjectTestTemplates } from './projectTestTemplates';
import { StarterCounterTile } from './starterCounterTile';
import { StarterHeroTile } from './starterHeroTile';

/** Populates the `starter` project template (hero section, SQLite-backed counter tile, and home page). */
export class StarterProjectTemplate {
  static populate(files: Map<string, string>, context: IProjectTemplateContext): void {
    const { packageName, version } = context;
    StarterHeroTile.populate(files, packageName);
    StarterCounterTile.populate(files);
    files.set('pages/home/page.json', ProjectBaseTemplates.pageMetaJson());
    files.set('pages/home/versions/1.json', StarterProjectTemplate.renderHomePage(packageName, version));
    ProjectTestTemplates.populateStarterTests(files);
  }

  private static renderHomePage(packageName: string, version: string): string {
    return ProjectBaseTemplates.pageDocumentJson({
      id: 'home',
      packageName,
      version,
      pattern: '/',
      children: [
        {
          id: 'hero-1',
          reference: ScaffoldNames.formatTileReference({ pkg: packageName, type: 'component', name: 'hero', version }),
          settings: {
            heading: `Welcome to ${packageName}`,
            lead: 'Built with portable Mosetta tiles, SSR, and SQLite server actions.',
            ctaLabel: 'Read Docs',
            ctaHref: 'https://docs.mosetta.dev',
          },
          children: [],
        },
        {
          id: 'counter-1',
          reference: ScaffoldNames.formatTileReference({ pkg: packageName, type: 'component', name: 'counter', version }),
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
