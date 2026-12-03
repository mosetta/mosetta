import { describe, expect, it } from 'vitest';
import { distributionDescriptor, mergePermissionDefinitions, permissionDefinitionsOf } from '../../build/src/build.mjs';
import { PermissionCatalogue } from '../../content/src/permissionCatalogue';
import { DiServerAction, DiServerEndpoint, ServerAction, ServerEndpoint, ServiceDescriber } from '../../server-action/src/server/server';
import { ServerActionToken } from '../../server-action/src/core/core';

const declaration = { name: 'reviews.approve', title: 'Approve', about: 'Approve a reviewed document', target: 'resource' };

describe('palette permission declarations', () => {
  it('ships validated declarations in the distribution descriptor consumed by the role catalogue', () => {
    const fileSystem = {
      readJson: (file: string) => file.endsWith('package.json') ? { name: 'reviews', version: '1.0.0', mosetta: { permissions: [declaration] } } : {},
      exists: () => false,
    };
    const descriptor = distributionDescriptor(fileSystem, { dir: '/reviews', namespace: 'reviews', version: '1.0.0' }, () => null);
    expect(descriptor.permissions).toEqual([declaration]);
    if (!descriptor.permissions) throw new Error('the palette lost its declared permissions');
    const catalogue = new PermissionCatalogue([{ brand: 'reviews', permissions: descriptor.permissions }]);
    expect(catalogue.get('reviews.approve')).toEqual(declaration);
  });

  it('supports scoped package names and dotted package segments while rejecting .. or trailing dots', () => {
    const scopedDecl = { name: '@acme/reviews.approve', title: 'Approve', about: 'Approve item', target: 'resource' as const };
    expect(permissionDefinitionsOf('@acme/reviews', [scopedDecl])).toEqual([scopedDecl]);
    expect(() => permissionDefinitionsOf('@acme/reviews', [{ ...scopedDecl, name: 'reviews.approve' }])).toThrow(/under @acme\/reviews/);
    expect(mergePermissionDefinitions('@acme/reviews', [scopedDecl], [scopedDecl])).toEqual([scopedDecl]);

    const dottedScoped = { name: '@acme/foo.bar.op', title: 'Op', about: 'Dotted scoped op', target: 'resource' as const };
    const dottedUnscoped = { name: 'foo.bar.op', title: 'Op', about: 'Dotted unscoped op', target: 'project' as const };
    expect(permissionDefinitionsOf('@acme/foo.bar', [dottedScoped])).toEqual([dottedScoped]);
    expect(mergePermissionDefinitions('@acme/foo.bar', [], [dottedScoped])).toEqual([dottedScoped]);
    expect(permissionDefinitionsOf('foo.bar', [dottedUnscoped])).toEqual([dottedUnscoped]);
    expect(mergePermissionDefinitions('foo.bar', [], [dottedUnscoped])).toEqual([dottedUnscoped]);

    for (const [brand, badName] of [
      ['@acme/foo..bar', '@acme/foo..bar.op'],
      ['@acme/foo.', '@acme/foo..op'],
      ['foo.', 'foo..op'],
    ] as const) {
      const badDecl = { name: badName, title: 'Bad', about: 'Invalid segment', target: 'resource' as const };
      expect(() => permissionDefinitionsOf(brand, [badDecl])).toThrow(/explicit operation/);
      expect(() => mergePermissionDefinitions(brand, [], [badDecl])).toThrow(/explicit operation/);
    }
  });

  it('rejects foreign prefixes, wildcard grants, duplicate operations and unknown declaration fields', () => {
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, name: 'content.edit' }])).toThrow(/under reviews/);
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, name: 'reviews.*' }])).toThrow(/explicit operation/);
    expect(() => permissionDefinitionsOf('reviews', [declaration, declaration])).toThrow(/duplicates/);
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, role: 'owner' }])).toThrow(/requires name/);
  });

  it('rejects an ambiguous target and unnamed permission, and bounds manifest input', () => {
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, target: 'any' }])).toThrow(/target/);
    expect(() => permissionDefinitionsOf('reviews', [{ ...declaration, about: '' }])).toThrow(/title and description/);
    expect(() => permissionDefinitionsOf('reviews', {})).toThrow(/array/);
    expect(() => permissionDefinitionsOf('reviews', Array(201).fill(declaration))).toThrow(/at most 200/);
    expect(permissionDefinitionsOf('reviews', undefined)).toEqual([]);
  });

  it('collects declarative permissions from server actions and endpoints and merges them with package.json#mosetta', () => {
    const approve = new ServerActionToken<{}, { ok: boolean }>({ actionName: 'approve' });
    const publish = new ServerActionToken<{}, { ok: boolean }>({ actionName: 'publish' });
    const publishPermission = { name: 'reviews.publish', title: 'Publish review', about: 'Publish an approved review', target: 'resource' as const };

    @DiServerAction(approve, { description: 'Approve a review', permission: declaration as typeof publishPermission })
    class ApproveAction extends ServerAction<{}, { ok: boolean }> {
      authorize() {
        return false;
      }

      createSchema({ builder }: { builder: { object: (v: Record<string, never>) => unknown } }) {
        return builder.object({}) as never;
      }

      action() {
        return Promise.resolve({ ok: true });
      }
    }

    @DiServerAction(publish, { description: 'Publish a review', permission: publishPermission })
    class PublishAction extends ServerAction<{}, { ok: boolean }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: { builder: { object: (v: Record<string, never>) => unknown } }) {
        return builder.object({}) as never;
      }

      action() {
        return Promise.resolve({ ok: true });
      }
    }

    @DiServerEndpoint('feed', { description: 'Export reviews', permission: declaration as typeof publishPermission })
    class FeedEndpoint extends ServerEndpoint {
      authorize() {
        return true;
      }

      handle() {
        return Promise.resolve(new Response('ok'));
      }
    }

    const described = ServiceDescriber.describe([ApproveAction, PublishAction, FeedEndpoint]);
    expect(described.permissions).toEqual([declaration, publishPermission]);

    const merged = mergePermissionDefinitions('reviews', [declaration], [...(described.permissions ?? [])]);
    expect(merged).toEqual([declaration, publishPermission]);
    expect(() => mergePermissionDefinitions('reviews', [declaration], [{ ...declaration, title: 'Different' }])).toThrow(/conflicts/);
    expect(() => mergePermissionDefinitions('reviews', [], [{ ...declaration, name: 'other.op' }])).toThrow(/under reviews/);
  });
});
