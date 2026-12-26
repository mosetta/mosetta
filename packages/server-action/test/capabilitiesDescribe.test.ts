import { describe, expect, it } from 'vitest';
import { DESCRIBE_HEADER, ServerActionStreamToken, ServerActionToken } from '../src/core/core';
import type { TActionCapability } from '../src/core/core';
import { defineServerSide, DiServerAction, DiServerStreamAction, ServerAction, ServerStreamAction, ServiceDescriber } from '../src/server/server';
import type { ICreateSchema } from '../src/server/server';

describe('Declarative action capabilities & blockContext parity', () => {
  it('emits empty capabilities by default, deduplicates declared capabilities, and strips duplicates from optionalCapabilities', () => {
    const plainToken = new ServerActionToken<{}, { ok: true }>({ actionName: 'plain' });
    const richToken = new ServerActionToken<{}, { ok: true }>({ actionName: 'rich', blockContext: true });
    const streamToken = new ServerActionStreamToken<{}, { n: number }>({ actionName: 'events', blockContext: true });

    @DiServerAction(plainToken, { description: 'No host capabilities needed' })
    class PlainAction extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({});
      }

      action() {
        return Promise.resolve({ ok: true as const });
      }
    }

    const mcp = { name: 'read_stats', description: 'Read site statistics', readOnly: true };
    @DiServerAction(richToken, {
      mcp,
      description: 'Reads block settings and content',
      capabilities: ['content.read', 'block.settings', 'content.read'],
      optionalCapabilities: ['content.read', 'actions.invoke', 'actions.invoke'],
    })
    class RichAction extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({});
      }

      action() {
        return Promise.resolve({ ok: true as const });
      }
    }

    @DiServerStreamAction(streamToken, {
      mcp: { ...mcp, name: 'stream_stats' },
      description: 'Streaming action with optional block settings',
      capabilities: ['actions.invoke'],
      optionalCapabilities: ['block.settings'],
      remote: true,
    })
    class EventsAction extends ServerStreamAction<{}, { n: number }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({});
      }

      stream() {
        return Promise.resolve();
      }
    }

    const described = ServiceDescriber.describe([PlainAction, RichAction, EventsAction]);
    expect(described.actions).toEqual([
      expect.objectContaining({ name: 'plain', capabilities: [] }),
      expect.objectContaining({ name: 'rich', mcp, input: expect.objectContaining({ type: 'object' }), capabilities: ['content.read', 'block.settings'], optionalCapabilities: ['actions.invoke'] }),
      expect.objectContaining({ name: 'events', mcp: { ...mcp, name: 'stream_stats' }, stream: true, remote: true, capabilities: ['actions.invoke'], optionalCapabilities: ['block.settings'] }),
    ]);
    expect(described.actions[0]?.mcp).toBeUndefined();
    expect(described.actions[0]?.optionalCapabilities).toBeUndefined();
  });

  it('rejects capability mismatches between ServerActionToken.blockContext and block.settings in both directions', async () => {
    const missingTokenFlag = new ServerActionToken<{}, { ok: true }>({ actionName: 'missingFlag' });
    @DiServerAction(missingTokenFlag, { capabilities: ['block.settings'] })
    class MissingFlagAction extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({});
      }

      action() {
        return Promise.resolve({ ok: true as const });
      }
    }

    expect(() => ServiceDescriber.describe([MissingFlagAction])).toThrow(/blockContext: true/);

    // Also verify describe HTTP endpoint surfaces 400 CAPABILITY_MISMATCH for mosetta build
    const server = defineServerSide({ services: [MissingFlagAction] });
    const res = await server.fetch(new Request('https://build.invalid/api/server-action/describe/describe', {
      method: 'POST',
      headers: { [DESCRIBE_HEADER]: '1' },
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('CAPABILITY_MISMATCH');

    const missingServerCap = new ServerActionToken<{}, { ok: true }>({ actionName: 'missingCap', blockContext: true });
    @DiServerAction(missingServerCap, { capabilities: ['content.read'] })
    class MissingCapAction extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({});
      }

      action() {
        return Promise.resolve({ ok: true as const });
      }
    }

    expect(() => ServiceDescriber.describe([MissingCapAction])).toThrow(/block\.settings/);
  });

  it('rejects unknown capability names with INVALID_CAPABILITY', () => {
    const badToken = new ServerActionToken<{}, { ok: true }>({ actionName: 'badCap' });
    @DiServerAction(badToken, { capabilities: ['unknown.cap' as unknown as TActionCapability] })
    class BadCapAction extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({});
      }

      action() {
        return Promise.resolve({ ok: true as const });
      }
    }

    expect(() => ServiceDescriber.describe([BadCapAction])).toThrow(/unknown capability/);
  });

  it('accepts all unified ADR-0095 capabilities in ACTION_CAPABILITIES', () => {
    const allCaps: readonly TActionCapability[] = [
      'content.read',
      'content.write',
      'media.read',
      'media.write',
      'previews.share',
      'code.read',
      'code.manage',
      'repositories.read',
      'database.read',
      'database.write',
      'actions.invoke',
      'admin.api',
      'block.settings',
      'secrets',
    ];
    const token = new ServerActionToken<{}, { ok: true }>({ actionName: 'allCaps', blockContext: true });
    @DiServerAction(token, { capabilities: allCaps })
    class AllCapsAction extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({});
      }

      action() {
        return Promise.resolve({ ok: true as const });
      }
    }

    const described = ServiceDescriber.describe([AllCapsAction]);
    expect(described.actions[0]?.capabilities).toEqual(allCaps);
  });
});
