/** Renders Vitest configuration and starter unit tests using `@mosetta/testing` for scaffolded projects. */
export class ProjectTestTemplates {
  static renderVitestConfig(): string {
    return [
      'import { defineConfig } from \'vitest/config\';',
      '',
      'export default defineConfig({',
      '  test: {',
      '    environment: \'node\',',
      '    include: [\'tests/**/*.test.{ts,tsx}\'],',
      '  },',
      '  esbuild: {',
      '    target: \'es2022\',',
      '    tsconfigRaw: {',
      '      compilerOptions: {',
      '        experimentalDecorators: true,',
      '        jsx: \'react-jsx\',',
      '      },',
      '    },',
      '  },',
      '});',
      '',
    ].join('\n');
  }

  static populateStarterTests(files: Map<string, string>): void {
    files.set('tests/counter.component.test.ts', ProjectTestTemplates.renderStarterComponentTest());
    files.set('tests/counter.server.test.ts', ProjectTestTemplates.renderStarterServerTest());
  }

  static populateBlankTests(files: Map<string, string>, packageName: string): void {
    files.set('tests/welcome.component.test.ts', ProjectTestTemplates.renderBlankComponentTest(packageName));
  }

  static populateBlogTests(files: Map<string, string>): void {
    files.set('tests/postList.component.test.ts', ProjectTestTemplates.renderBlogComponentTest());
    files.set('tests/postList.server.test.ts', ProjectTestTemplates.renderBlogServerTest());
  }

  private static renderStarterComponentTest(): string {
    return `import { describe, expect, it } from 'vitest';
import { renderTile } from '@mosetta/testing';
import counterTile from '../tiles/counter/counter.component';

describe('counter tile component', () => {
  it('renders settings and updates the count when +1 is clicked', async () => {
    let count = 3;
    const view = await renderTile(counterTile, {
      settings: { label: 'Clicks', counterKey: 'home' },
      actions: {
        read: () => ({ key: 'home', count }),
        bump: (input) => {
          count += (input as { step?: number }).step ?? 1;
          return { key: 'home', count };
        },
      },
    });

    try {
      expect(view.query('.counter__label')?.textContent).toBe('Clicks');
      expect(view.query('.counter__value')?.textContent).toBe('3');

      await view.click('.counter__button');
      expect(view.query('.counter__value')?.textContent).toBe('4');
      expect(view.actionCalls.some((call) => call.actionName === 'bump')).toBe(true);
    } finally {
      await view.unmount();
    }
  });
});
`;
  }

  private static renderStarterServerTest(): string {
    return `import { describe, expect, it } from 'vitest';
import { createActionTestEnv } from '@mosetta/testing';
import counterServer from '../tiles/counter/counter.server';
import { bumpCountToken, readCountToken } from '../tiles/counter/counterCommon';

describe('counter server actions', () => {
  it('persists increments in in-memory SQLite and rejects invalid input', async () => {
    const env = await createActionTestEnv(counterServer);
    try {
      const initial = await env.invoke(readCountToken, { key: 'home' });
      expect(initial.ok).toBe(true);
      expect(initial.data).toEqual({ key: 'home', count: 0 });

      const bumped = await env.invoke(bumpCountToken, { key: 'home', step: 2 });
      expect(bumped.ok).toBe(true);
      expect(bumped.data).toEqual({ key: 'home', count: 2 });

      const reloaded = await env.invoke(readCountToken, { key: 'home' });
      expect(reloaded.data).toEqual({ key: 'home', count: 2 });

      const invalid = await env.invoke(bumpCountToken, { key: '', step: 99 });
      expect(invalid.ok).toBe(false);
      expect(invalid.status).toBe(400);
    } finally {
      env.dispose();
    }
  });
});
`;
  }

  private static renderBlankComponentTest(packageName: string): string {
    return `import { describe, expect, it } from 'vitest';
import { renderTile } from '@mosetta/testing';
import welcomeTile from '../tiles/welcome/welcome.component';

describe('welcome tile component', () => {
  it('renders the project heading and docs link', async () => {
    const view = await renderTile(welcomeTile);
    try {
      expect(view.query('.welcome__title')?.textContent).toBe(${JSON.stringify(packageName)});
      expect(view.query('a')?.getAttribute('href')).toBe('https://docs.mosetta.dev');
    } finally {
      await view.unmount();
    }
  });
});
`;
  }

  private static renderBlogComponentTest(): string {
    return `import { describe, expect, it } from 'vitest';
import { renderTile } from '@mosetta/testing';
import postListTile from '../tiles/postList/postList.component';

describe('postList tile component', () => {
  it('renders mocked blog posts and handles server errors', async () => {
    const view = await renderTile(postListTile, {
      settings: { heading: 'Latest Posts', limit: 5 },
      actions: {
        list: () => ({
          posts: [
            {
              slug: 'hello-world',
              title: 'Hello, World',
              summary: 'First post',
              body: 'Body copy',
              publishedAt: '2026-01-01',
            },
          ],
        }),
      },
    });
    try {
      expect(view.query('.post-list__heading')?.textContent).toBe('Latest Posts');
      expect(view.text()).toContain('Hello, World');
    } finally {
      await view.unmount();
    }

    const failed = await renderTile(postListTile, {
      actions: { list: { error: { code: 'DB_ERROR', message: 'unavailable' } } },
    });
    try {
      expect(failed.query('[role="alert"]')?.textContent).toContain('Failed to load posts.');
    } finally {
      await failed.unmount();
    }
  });
});
`;
  }

  private static renderBlogServerTest(): string {
    return `import { describe, expect, it } from 'vitest';
import { createActionTestEnv } from '@mosetta/testing';
import postListServer from '../tiles/postList/postList.server';
import { listPostsToken } from '../tiles/postList/postListCommon';

describe('postList server actions', () => {
  it('runs migrations in SQLite, returns seeded posts, and validates input', async () => {
    const env = await createActionTestEnv(postListServer);
    try {
      const list = await env.invoke(listPostsToken, { limit: 10 });
      expect(list.ok).toBe(true);
      expect(list.data?.posts.map((post) => post.slug)).toContain('hello-world');

      const detail = await env.invoke(listPostsToken, { limit: 1, slug: 'hello-world' });
      expect(detail.data?.posts).toHaveLength(1);

      const invalid = await env.invoke(listPostsToken, { limit: 0 });
      expect(invalid.ok).toBe(false);
      expect(invalid.status).toBe(400);
    } finally {
      env.dispose();
    }
  });
});
`;
  }
}
