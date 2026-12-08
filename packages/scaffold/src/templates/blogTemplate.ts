import { ScaffoldNames } from '../validation';
import { BlogPostHeaderTile } from './blogPostHeaderTile';
import { BlogPostListTile } from './blogPostListTile';
import { ProjectBaseTemplates } from './projectBaseTemplates';
import type { IProjectTemplateContext } from './projectBaseTemplates';
import { ProjectTestTemplates } from './projectTestTemplates';

/** Populates the `blog` project template (masthead, SQLite-backed post list/detail tile, index and post pages). */
export class BlogProjectTemplate {
  static populate(files: Map<string, string>, context: IProjectTemplateContext): void {
    const { packageName, version } = context;
    BlogPostHeaderTile.populate(files, packageName);
    BlogPostListTile.populate(files);
    files.set('pages/home/page.json', ProjectBaseTemplates.pageMetaJson());
    files.set('pages/home/versions/1.json', BlogProjectTemplate.renderHomePage(packageName, version));
    files.set('pages/post/page.json', ProjectBaseTemplates.pageMetaJson());
    files.set('pages/post/versions/1.json', BlogProjectTemplate.renderPostPage(packageName, version));
    ProjectTestTemplates.populateBlogTests(files);
  }

  private static renderHomePage(packageName: string, version: string): string {
    return ProjectBaseTemplates.pageDocumentJson({
      id: 'home',
      packageName,
      version,
      pattern: '/',
      children: [
        {
          id: 'blog-header',
          reference: ScaffoldNames.formatTileReference({ pkg: packageName, type: 'component', name: 'postHeader', version }),
          settings: { blogTitle: `${packageName} Blog`, tagline: 'Notes and release updates.' },
          children: [],
        },
        {
          id: 'blog-posts',
          reference: ScaffoldNames.formatTileReference({ pkg: packageName, type: 'component', name: 'postList', version }),
          settings: { heading: 'Latest Posts', limit: 10 },
          children: [],
        },
      ],
    });
  }

  private static renderPostPage(packageName: string, version: string): string {
    return ProjectBaseTemplates.pageDocumentJson({
      id: 'post',
      packageName,
      version,
      pattern: '/post/{slug}',
      children: [
        {
          id: 'post-header',
          reference: ScaffoldNames.formatTileReference({ pkg: packageName, type: 'component', name: 'postHeader', version }),
          settings: { blogTitle: `${packageName} Blog`, tagline: 'Notes and release updates.' },
          children: [],
        },
        {
          id: 'post-detail',
          reference: ScaffoldNames.formatTileReference({ pkg: packageName, type: 'component', name: 'postList', version }),
          settings: { heading: 'Article', limit: 1 },
          children: [],
        },
      ],
    });
  }
}
