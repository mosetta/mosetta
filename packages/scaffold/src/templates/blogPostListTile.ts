/** Renders the SQLite-backed `postList` tile files for the `blog` project template. */
export class BlogPostListTile {
  static populate(files: Map<string, string>): void {
    files.set('tiles/postList/postListCommon.ts', BlogPostListTile.renderCommon());
    files.set('tiles/postList/postList.settings.ts', BlogPostListTile.renderSettings());
    files.set('tiles/postList/postList.server.ts', BlogPostListTile.renderServer());
    files.set('tiles/postList/postList.component.tsx', BlogPostListTile.renderComponent());
    files.set('tiles/postList/postList.styles.css', BlogPostListTile.renderStyles());
  }

  private static renderCommon(): string {
    return `import { ServerActionToken } from '@mosetta/server-action/core';

export interface IBlogPost {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly publishedAt: string;
}

export interface IListPostsInput {
  readonly limit: number;
  readonly slug?: string;
}

export interface IListPostsOutput {
  readonly posts: readonly IBlogPost[];
}

export const listPostsToken = new ServerActionToken<IListPostsInput, IListPostsOutput>({
  actionName: 'list',
  tags: ['posts'],
});
`;
  }

  private static renderSettings(): string {
    return `import { bindable, settingsOf, z } from '@mosetta/settings';

export interface IPostListSettings {
  readonly heading: string;
  readonly limit: number;
}

export const settings = settingsOf<IPostListSettings>()(z.object({
  heading: bindable(z.string().describe('Section heading above the list of posts')),
  limit: z.number().int().min(1).max(50).describe('Maximum number of posts to load'),
}).describe('SQLite-backed list and detail reader for blog posts'));
`;
  }

  private static renderServer(): string {
    return `${BlogPostListTile.renderServerHeader()}\n${BlogPostListTile.renderServerAction()}`;
  }

  private static renderServerHeader(): string {
    return `import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ServerAction,
} from '@mosetta/server-action/server';
import type {
  ICreateSchema,
  IDatabase,
  IMigration,
  IServerActionAccess,
  IServerActionPayload,
} from '@mosetta/server-action/server';
import { listPostsToken } from './postListCommon';
import type { IBlogPost, IListPostsInput, IListPostsOutput } from './postListCommon';

const MIGRATIONS: readonly IMigration[] = [
  {
    name: '001_blog_posts',
    sql: 'CREATE TABLE IF NOT EXISTS blog_posts (slug TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL, published_at TEXT NOT NULL)',
  },
  {
    name: '002_seed_first_post',
    sql: "INSERT OR IGNORE INTO blog_posts (slug, title, summary, body, published_at) VALUES ('hello-world', 'Hello, World', 'First post stored in SQLite.', 'Edit this post or add more rows through server actions.', '2026-01-01')",
  },
];

interface IPostRow {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly published_at: string;
}

function toPost(row: IPostRow): IBlogPost {
  return {
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    body: row.body,
    publishedAt: row.published_at,
  };
}`;
  }

  private static renderServerAction(): string {
    return `
@DiServerAction(listPostsToken, { description: 'List published blog posts or fetch one by slug', readOnly: true, capabilities: ['database.write'] })
class ListPostsAction extends ServerAction<IListPostsInput, IListPostsOutput> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {
    super();
  }

  authorize(_access: IServerActionAccess<IListPostsInput>) {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      limit: builder.number().int().min(1).max(50),
      slug: builder.string().min(1).max(120).optional(),
    });
  }

  async action({ input }: IServerActionPayload<IListPostsInput>): Promise<IListPostsOutput> {
    await this.database.migrate(MIGRATIONS);
    if (input.slug) {
      const row = await this.database
        .prepare('SELECT slug, title, summary, body, published_at FROM blog_posts WHERE slug = ?')
        .bind(input.slug)
        .first<IPostRow>();
      return { posts: row ? [toPost(row)] : [] };
    }
    const { results } = await this.database
      .prepare('SELECT slug, title, summary, body, published_at FROM blog_posts ORDER BY published_at DESC LIMIT ?')
      .bind(input.limit)
      .all<IPostRow>();
    return { posts: results.map(toPost) };
  }
}

export default defineServerSide({ services: [ListPostsAction] });
`;
  }

  private static renderComponent(): string {
    return `import { defineComponentSide, Link, useRouteParam, useSettings } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { listPostsToken } from './postListCommon';
import type { IPostListSettings } from './postList.settings';
import './postList.styles.css';

export default defineComponentSide<IPostListSettings>({
  Component() {
    const { heading, limit } = useSettings<IPostListSettings>();
    const slug = useRouteParam('slug');
    const query = useServerAction({
      token: listPostsToken,
      input: slug ? { limit: 1, slug } : { limit },
      start: EServerActionStart.START_FROM_SERVER,
    });

    if (query.isLoading()) {
      return <section className="post-list"><p>Loading posts...</p></section>;
    }

    if (query.isError()) {
      return <section className="post-list"><p role="alert">Failed to load posts.</p></section>;
    }

    const posts = query.isSuccess() ? query.serverData.posts : [];

    if (slug) {
      const post = posts[0];
      return (
        <article className="post-list post-list--detail">
          {post ? (
            <>
              <h1 className="post-list__title">{post.title}</h1>
              <time className="post-list__date">{post.publishedAt}</time>
              <p className="post-list__body">{post.body}</p>
            </>
          ) : (
            <p>Post not found.</p>
          )}
          <Link href="/"
                className="post-list__back">
            Back to all posts
          </Link>
        </article>
      );
    }

    return (
      <section className="post-list">
        <h2 className="post-list__heading">{heading}</h2>
        <ul className="post-list__items">
          {posts.map((post) => (
            <li key={post.slug}
                className="post-list__item">
              <Link href={'/post/' + post.slug}
                    className="post-list__link">
                {post.title}
              </Link>
              <time className="post-list__date">{post.publishedAt}</time>
              <p className="post-list__summary">{post.summary}</p>
            </li>
          ))}
        </ul>
      </section>
    );
  },
  bindable: { heading: 'text' },
  defaultSettings() {
    return { heading: 'Latest Posts', limit: 10 };
  },
});
`;
  }

  private static renderStyles(): string {
    return `.post-list {
  max-width: 48rem;
  margin: 0 auto;
  padding: 0 1.5rem 3rem;
  font-family: system-ui, -apple-system, sans-serif;
  color: #0f172a;
}

.post-list__heading {
  margin: 0 0 1.25rem;
  font-size: 1.25rem;
}

.post-list__items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 1.25rem;
}

.post-list__item {
  padding: 1.25rem;
  border: 1px solid #e2e8f0;
  border-radius: 0.75rem;
}

.post-list__link {
  display: block;
  font-size: 1.125rem;
  font-weight: 600;
  color: #0f172a;
  text-decoration: none;
}

.post-list__date {
  display: block;
  margin-top: 0.25rem;
  font-size: 0.875rem;
  color: #64748b;
}

.post-list__summary,
.post-list__body {
  margin: 0.75rem 0 0;
  color: #334155;
  line-height: 1.6;
}

.post-list__back {
  display: inline-block;
  margin-top: 1.5rem;
  color: #0f172a;
}
`;
  }
}
