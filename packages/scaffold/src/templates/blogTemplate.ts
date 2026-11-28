import { ScaffoldNames } from '../validation';
import { BlogPostHeaderTile } from './blogPostHeaderTile';
import { BlogPostListTile } from './blogPostListTile';
import { ProjectBaseTemplates } from './projectBaseTemplates';
import type { IProjectTemplateContext } from './projectBaseTemplates';

/** Populates the `blog` project template (masthead, SQLite-backed post list/detail tile, index and post pages). */
export class BlogProjectTemplate {
  static populate(files: Map<string, string>, context: IProjectTemplateContext): void {
    const { brand, version } = context;
    BlogPostHeaderTile.populate(files, brand);
    BlogPostListTile.populate(files);
    files.set('pages/home/page.json', ProjectBaseTemplates.pageMetaJson());
    files.set('pages/home/versions/1.json', BlogProjectTemplate.renderHomePage(brand, version));
    files.set('pages/post/page.json', ProjectBaseTemplates.pageMetaJson());
    files.set('pages/post/versions/1.json', BlogProjectTemplate.renderPostPage(brand, version));
  }

  private static renderHomePage(brand: string, version: string): string {
    return ProjectBaseTemplates.pageDocumentJson({
      id: 'home',
      brand,
      version,
      pattern: '/',
      children: [
        {
          id: 'blog-header',
          reference: ScaffoldNames.formatTileReference({ brand, type: 'component', name: 'postHeader', version }),
          settings: { blogTitle: `${brand} Blog`, tagline: 'Notes and release updates.' },
          children: [],
        },
        {
          id: 'blog-posts',
          reference: ScaffoldNames.formatTileReference({ brand, type: 'component', name: 'postList', version }),
          settings: { heading: 'Latest Posts', limit: 10 },
          children: [],
        },
      ],
    });
  }

  private static renderPostPage(brand: string, version: string): string {
    return ProjectBaseTemplates.pageDocumentJson({
      id: 'post',
      brand,
      version,
      pattern: '/post/{slug}',
      children: [
        {
          id: 'post-header',
          reference: ScaffoldNames.formatTileReference({ brand, type: 'component', name: 'postHeader', version }),
          settings: { blogTitle: `${brand} Blog`, tagline: 'Notes and release updates.' },
          children: [],
        },
        {
          id: 'post-detail',
          reference: ScaffoldNames.formatTileReference({ brand, type: 'component', name: 'postList', version }),
          settings: { heading: 'Article', limit: 1 },
          children: [],
        },
      ],
    });
  }
}
