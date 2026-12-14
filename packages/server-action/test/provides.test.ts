import { describe, expect, it } from 'vitest';
import { ServerActionToken } from '../src/core/core';
import { DiServerAction, ServerAction } from '../src/server/definitions';
import { ServiceDescriber } from '../src/server/describe';

const badgesToken = new ServerActionToken<{ readonly ids: readonly string[] }, { readonly items: readonly string[] }>({
  actionName: 'entityBadges',
});

@DiServerAction(badgesToken, {
  description: 'Return entity badges for Workbench lists',
  capabilities: [],
  provides: 'mosetta.entity-badges',
})
class SinglePointAction extends ServerAction<{ readonly ids: readonly string[] }, { readonly items: readonly string[] }> {
  override authorize(): boolean {
    return true;
  }

  override createSchema({ builder }: { builder: typeof import('zod').z }) {
    return builder.object({ ids: builder.array(builder.string()) });
  }

  override action(): Promise<{ readonly items: readonly string[] }> {
    return Promise.resolve({ items: [] });
  }
}

const multiToken = new ServerActionToken<Record<string, never>, { readonly ok: true }>({ actionName: 'multiPoint' });

@DiServerAction(multiToken, {
  capabilities: [],
  provides: ['mosetta.entity-badges', 'mosetta.entity-badges', 'shop.product-signals'],
})
class MultiPointAction extends ServerAction<Record<string, never>, { readonly ok: true }> {
  override authorize(): boolean {
    return true;
  }

  override createSchema({ builder }: { builder: typeof import('zod').z }) {
    return builder.object({});
  }

  override action(): Promise<{ readonly ok: true }> {
    return Promise.resolve({ ok: true });
  }
}

const badToken = new ServerActionToken<Record<string, never>, { readonly ok: true }>({ actionName: 'badPoint' });

@DiServerAction(badToken, {
  capabilities: [],
  provides: 'not-namespaced',
})
class InvalidPointAction extends ServerAction<Record<string, never>, { readonly ok: true }> {
  override authorize(): boolean {
    return true;
  }

  override createSchema({ builder }: { builder: typeof import('zod').z }) {
    return builder.object({});
  }

  override action(): Promise<{ readonly ok: true }> {
    return Promise.resolve({ ok: true });
  }
}

describe('@DiServerAction provides metadata', () => {
  it('serializes single and multi-point provides declarations into IDescribedAction', () => {
    const described = ServiceDescriber.describe([SinglePointAction, MultiPointAction]);
    expect(described.actions).toHaveLength(2);
    expect(described.actions[0]?.provides).toEqual(['mosetta.entity-badges']);
    expect(described.actions[1]?.provides).toEqual(['mosetta.entity-badges', 'shop.product-signals']);
  });

  it('rejects malformed provides identifiers with INVALID_EXTENSION_POINT', () => {
    expect(() => ServiceDescriber.describe([InvalidPointAction])).toThrow(/invalid extension point/i);
  });
});
