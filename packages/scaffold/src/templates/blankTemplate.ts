import { ScaffoldNames } from '../validation';
import { ProjectBaseTemplates } from './projectBaseTemplates';
import type { IProjectTemplateContext } from './projectBaseTemplates';
import { ProjectTestTemplates } from './projectTestTemplates';

/** Populates the minimal `blank` project template (single welcome tile and home page). */
export class BlankProjectTemplate {
  static populate(files: Map<string, string>, context: IProjectTemplateContext): void {
    const { packageName, version } = context;
    files.set('tiles/welcome/welcome.component.tsx', BlankProjectTemplate.renderWelcomeComponent(packageName));
    files.set('tiles/welcome/welcome.styles.css', BlankProjectTemplate.renderWelcomeStyles());
    files.set('pages/home/page.json', ProjectBaseTemplates.pageMetaJson());
    files.set('pages/home/versions/1.json', BlankProjectTemplate.renderHomePage(packageName, version));
    ProjectTestTemplates.populateBlankTests(files, packageName);
  }

  private static renderWelcomeComponent(packageName: string): string {
    return [
      'import { defineComponentSide } from \'@mosetta/react\';',
      'import \'./welcome.styles.css\';',
      '',
      'export default defineComponentSide<Record<string, never>>({',
      '  Component() {',
      '    return (',
      '      <main className="welcome">',
      `        <h1 className="welcome__title">${packageName}</h1>`,
      '        <p className="welcome__copy">',
      '          Open <a href="/workbench">/workbench</a> to compose pages or run{ }',
      '          <code>mosetta add tile myTile</code> to generate your first tile.',
      '        </p>',
      '      </main>',
      '    );',
      '  },',
      '  defaultSettings() {',
      '    return {};',
      '  },',
      '});',
      '',
    ].join('\n');
  }

  private static renderWelcomeStyles(): string {
    return [
      '.welcome {',
      '  max-width: 40rem;',
      '  margin: 4rem auto;',
      '  padding: 2rem;',
      '  border: 1px solid #e2e8f0;',
      '  border-radius: 0.75rem;',
      '  font-family: system-ui, -apple-system, sans-serif;',
      '  color: #0f172a;',
      '}',
      '',
      '.welcome__title {',
      '  margin: 0 0 0.75rem;',
      '  font-size: 1.75rem;',
      '}',
      '',
      '.welcome__copy {',
      '  margin: 0;',
      '  color: #475569;',
      '  line-height: 1.6;',
      '}',
      '',
    ].join('\n');
  }

  private static renderHomePage(packageName: string, version: string): string {
    return ProjectBaseTemplates.pageDocumentJson({
      id: 'home',
      packageName,
      version,
      pattern: '/',
      children: [
        {
          id: 'welcome-1',
          reference: ScaffoldNames.formatTileReference({ pkg: packageName, type: 'component', name: 'welcome', version }),
          settings: {},
          children: [],
        },
      ],
    });
  }
}
