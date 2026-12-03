import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import { ContentBaseError, ContentInvariantError } from '../src/errors';
import { ContentCommandError } from '../src/commandError';
import { PageEditEngine, PageEditError, PageOutline } from '../src/pageEdits';
import { PublishValidationError } from '../src/publisher';
import { ContentError } from '../src/repository';
import { SiteIconError } from '../src/siteIcon';
import { SiteIconMutationError } from '../src/siteIconMutations';
import { ContentTransportError } from '../src/transport';
import { mediaObjectKey, mediaReference } from '../src/media';
import { mediaDigest } from '../src/mediaDigest';
import { PageTreeOps } from '../src/editing';
import type { IPageDoc } from '../src/model';

describe('@mosetta/content error hierarchy', () => {
  it('migrates all 7 domain error classes onto ContentBaseError/AppError while preserving properties', () => {
    const cmdErr = new ContentCommandError('PUBLISH_VALIDATION', ['missing title']);
    expect(cmdErr).toBeInstanceOf(AppError);
    expect(cmdErr).toBeInstanceOf(ContentBaseError);
    expect(cmdErr.code).toBe('PUBLISH_VALIDATION');
    expect(cmdErr.issues).toEqual(['missing title']);
    expect(cmdErr.message).toBe('Content command refused');

    const editErr = new PageEditError('bad op', ['ops[0]']);
    expect(editErr).toBeInstanceOf(AppError);
    expect(editErr).toBeInstanceOf(ContentBaseError);
    expect(editErr.message).toBe('bad op');
    expect(editErr.details).toEqual(['ops[0]']);
    expect(AppError.isAppError(editErr, 'PAGE_EDIT_ERROR')).toBe(true);

    const pubErr = new PublishValidationError(['unknown tile']);
    expect(pubErr).toBeInstanceOf(ContentBaseError);
    expect(pubErr.issues).toEqual(['unknown tile']);
    expect(pubErr.message).toBe('publish validation failed: unknown tile');

    const repoErr = new ContentError('LOCKED', 'frozen');
    expect(repoErr).toBeInstanceOf(ContentBaseError);
    expect(repoErr.code).toBe('LOCKED');
    expect(repoErr.status).toBe(423);
    expect(repoErr.message).toBe('frozen');

    const iconErr = new SiteIconError('unsafe svg');
    expect(iconErr).toBeInstanceOf(ContentBaseError);
    expect(iconErr.message).toBe('unsafe svg');

    const iconMutErr = new SiteIconMutationError(403);
    expect(iconMutErr).toBeInstanceOf(ContentBaseError);
    expect(iconMutErr.status).toBe(403);
    expect(iconMutErr.message).toBe('The site icon could not be changed.');

    const transportErr = new ContentTransportError(412, 'stale seq');
    expect(transportErr).toBeInstanceOf(ContentBaseError);
    expect(transportErr.status).toBe(412);
    expect(transportErr.message).toBe('stale seq');
  });

  it('throws ContentInvariantError instead of raw Error on invalid media inputs', async () => {
    expect(() => mediaObjectKey('x.svg', 'image/svg+xml')).toThrow(ContentInvariantError);
    expect(() => mediaReference({ resourceId: 'bad', incarnation: 'bad' })).toThrow(ContentInvariantError);
    const empty = new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    });
    await expect(mediaDigest(empty, 0)).rejects.toThrow(ContentInvariantError);
  });
});

describe('@mosetta/content OOP classes', () => {
  const samplePage: IPageDoc = {
    id: 'root',
    reference: '@mosetta/ui@1.0.0/page/component',
    pattern: '/hello',
    children: [
      {
        id: 'node-1',
        reference: '@mosetta/ui@1.0.0/heading/component',
        settings: { text: 'Welcome' },
        children: [],
      },
    ],
  };

  it('formats outlines, lists nodes, and applies batched edits via PageOutline and PageEditEngine', () => {
    expect(PageOutline.countBlocks(samplePage)).toBe(2);
    expect(PageOutline.nodesOf(samplePage).map((n) => n.id)).toEqual(['root', 'node-1']);
    expect(PageOutline.outlineOf(samplePage)).toContain('route /hello');

    const edited = PageEditEngine.applyEdits(samplePage, [
      { op: 'set', node: 'node-1', path: ['text'], value: 'Updated' },
      { op: 'route', pattern: '/updated' },
    ]);
    expect(edited.page.pattern).toBe('/updated');
    expect(PageTreeOps.findNode(edited.page, 'node-1')?.settings?.text).toBe('Updated');
    expect(edited.page.history).toHaveLength(1);
    expect(edited.done).toEqual(['set node-1 › text', 'route /updated']);
  });

  it('supports scoped @scope/pkg and multi-segment tiles in PageEditEngine upgrade/insert/reference', () => {
    const scopedPage: IPageDoc = {
      id: 'root',
      reference: '@acme/site@1.0.0/shell/main/component',
      pattern: '/scoped',
      children: [
        { id: 'n1', reference: '@acme/ui@1.0.0/forms/button/component', children: [] },
        { id: 'n2', reference: '@acme/ui@1.0.0/forms/card', children: [] },
      ],
    };
    const upgraded = PageEditEngine.applyEdits(scopedPage, [
      { op: 'upgrade', palette: '@acme/ui', version: '2.0.0' },
      { op: 'insert', parent: 'root', block: { reference: '@acme/ui@2.0.0/forms/badge/component' } },
      { op: 'reference', node: 'n1', reference: '@acme/ui@2.0.0/forms/link/component' },
    ]);
    expect(upgraded.page.children.map((c) => c.reference)).toEqual([
      '@acme/ui@2.0.0/forms/link/component',
      '@acme/ui@2.0.0/forms/card',
      '@acme/ui@2.0.0/forms/badge/component',
    ]);
    expect(PageOutline.nodesOf(upgraded.page)[1]?.block).toBe('@acme/ui/forms/link');
  });
});
