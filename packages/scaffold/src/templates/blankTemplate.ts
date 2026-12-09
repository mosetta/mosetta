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
      '        <span className="welcome__badge">Mosetta Project</span>',
      `        <h1 className="welcome__title">${packageName}</h1>`,
      '        <p className="welcome__copy">',
      '          This blank Mosetta workspace is ready for your first tiles and pages. Open the visual',
      '          Workbench to compose routes or scaffold a new tile from the CLI.',
      '        </p>',
      '        <div className="welcome__actions">',
      '          <a className="welcome__cta" href="/workbench">Open Workbench</a>',
      '          <a className="welcome__cta welcome__cta--ghost" href="/workbench/palettes">Tile Palettes</a>',
      '        </div>',
      '        <p className="welcome__cmd">',
      '          Next step: <code>mosetta add tile myTile</code>',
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
      '  max-width: 44rem;',
      '  margin: 4rem auto;',
      '  padding: 2.25rem;',
      '  border: 1px solid #e2e8f0;',
      '  border-radius: 0.75rem;',
      '  font-family: system-ui, -apple-system, sans-serif;',
      '  color: #0f172a;',
      '}',
      '',
      '.welcome__badge {',
      '  display: inline-block;',
      '  margin-bottom: 0.75rem;',
      '  padding: 0.2rem 0.6rem;',
      '  border-radius: 999px;',
      '  background: #eef2ff;',
      '  color: #3730a3;',
      '  font-size: 0.75rem;',
      '  font-weight: 600;',
      '  text-transform: uppercase;',
      '  letter-spacing: 0.05em;',
      '}',
      '',
      '.welcome__title {',
      '  margin: 0 0 0.75rem;',
      '  font-size: 1.9rem;',
      '}',
      '',
      '.welcome__copy {',
      '  margin: 0 0 1.25rem;',
      '  color: #475569;',
      '  line-height: 1.6;',
      '}',
      '',
      '.welcome__actions {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  gap: 0.75rem;',
      '  margin-bottom: 1.25rem;',
      '}',
      '',
      '.welcome__cta {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  padding: 0.55rem 1.1rem;',
      '  border: 1px solid #0f172a;',
      '  border-radius: 0.5rem;',
      '  background: #0f172a;',
      '  color: #ffffff;',
      '  text-decoration: none;',
      '  font-weight: 500;',
      '}',
      '',
      '.welcome__cta--ghost {',
      '  background: transparent;',
      '  color: #0f172a;',
      '}',
      '',
      '.welcome__cmd {',
      '  margin: 0;',
      '  font-size: 0.9rem;',
      '  color: #475569;',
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
