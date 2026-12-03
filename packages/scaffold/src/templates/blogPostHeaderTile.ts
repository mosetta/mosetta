/** Renders the `postHeader` masthead tile files for the `blog` project template. */
export class BlogPostHeaderTile {
  static populate(files: Map<string, string>, packageName: string): void {
    files.set('tiles/postHeader/postHeader.settings.ts', BlogPostHeaderTile.renderSettings());
    files.set('tiles/postHeader/postHeader.component.tsx', BlogPostHeaderTile.renderComponent(packageName));
    files.set('tiles/postHeader/postHeader.styles.css', BlogPostHeaderTile.renderStyles());
  }

  private static renderSettings(): string {
    return `import { bindable, settingsOf, z } from '@mosetta/settings';

export interface IPostHeaderSettings {
  readonly blogTitle: string;
  readonly tagline?: string;
}

export const settings = settingsOf<IPostHeaderSettings>()(z.object({
  blogTitle: bindable(z.string().describe('Blog masthead title')),
  tagline: bindable(z.string().describe('Optional short tagline below the masthead')).optional(),
}).describe('Blog masthead shown on the index and post pages'));
`;
  }

  private static renderComponent(packageName: string): string {
    return `import { defineComponentSide, Link, useRouteParam, useSettings } from '@mosetta/react';
import type { IPostHeaderSettings } from './postHeader.settings';
import './postHeader.styles.css';

export default defineComponentSide<IPostHeaderSettings>({
  Component() {
    const { blogTitle, tagline } = useSettings<IPostHeaderSettings>();
    const slug = useRouteParam('slug');
    return (
      <header className="post-header">
        <div className="post-header__bar">
          <Link href="/"
                className="post-header__brand">
            {blogTitle}
          </Link>
          {slug ? <span className="post-header__slug">/post/{slug}</span> : null}
        </div>
        {tagline ? <p className="post-header__tagline">{tagline}</p> : null}
      </header>
    );
  },
  bindable: { blogTitle: 'text', tagline: 'text' },
  defaultSettings() {
    return { blogTitle: '${packageName} Blog', tagline: 'Notes and release updates.' };
  },
});
`;
  }

  private static renderStyles(): string {
    return `.post-header {
  max-width: 48rem;
  margin: 0 auto 2rem;
  padding: 2rem 1.5rem 1rem;
  border-bottom: 1px solid #e2e8f0;
  font-family: system-ui, -apple-system, sans-serif;
}

.post-header__bar {
  display: flex;
  align-items: baseline;
  gap: 0.75rem;
}

.post-header__brand {
  font-size: 1.5rem;
  font-weight: 700;
  color: #0f172a;
  text-decoration: none;
}

.post-header__slug {
  color: #64748b;
  font-size: 0.875rem;
}

.post-header__tagline {
  margin: 0.5rem 0 0;
  color: #475569;
}
`;
  }
}
