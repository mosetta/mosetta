import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TelemetryHandle } from '@mosetta/telemetry-core';
import { TelemetrySchemaValidator } from '@mosetta/telemetry-core';
import { discoverModulesIn } from '../../build/src/discovery.mjs';
import { describeTelemetryEvents } from '../../build/src/telemetryEvents.mjs';
import { NodeFileSystem, frameworkDirOf, frameworkResolutions } from '../../build/src/node.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';

const checkoutStarted = TelemetrySchemaValidator.defineEvent({
  name: 'checkout.started',
  description: 'Visitor entered checkout.',
  stage: 'client',
  fields: {
    orderId: { type: 'id', required: true },
    currency: { type: 'enum', values: ['USD', 'EUR', 'RUB'] as const, required: true },
    total: { type: 'number', unit: 'USD', required: true },
    couponApplied: { type: 'boolean' },
    scheduledAt: { type: 'date' },
    note: { type: 'string', maxLength: 32 },
  },
});

const itemAdded = TelemetrySchemaValidator.defineEvent({
  name: 'cart.item.added',
  fields: {
    sku: { type: 'id', required: true },
    qty: { type: 'number' },
  },
});

describe('@mosetta/telemetry-core tokens & typed emit', () => {
  it('defines granular tokens, assembles arrays, and rejects duplicates or invalid enums', () => {
    const events = TelemetrySchemaValidator.defineEvents([checkoutStarted, itemAdded]);
    expect(events).toHaveLength(2);
    expect(checkoutStarted.schema.fields.currency.values).toEqual(['USD', 'EUR', 'RUB']);
    expect(checkoutStarted.toJSON()).toEqual(checkoutStarted.schema);

    expect(() => TelemetrySchemaValidator.defineEvents([checkoutStarted, checkoutStarted])).toThrow(/Duplicate/);
    expect(() => TelemetrySchemaValidator.defineEvent({ name: '123-bad', fields: {} })).toThrow(/Invalid telemetry event name/);
    expect(() => TelemetrySchemaValidator.defineEvent({
      name: 'bad.enum',
      fields: {
        // @ts-expect-error runtime guard for empty enum
        state: { type: 'enum', values: [] },
      },
    })).toThrow(/at least one allowed value/);
  });

  it('validates and strips undeclared or wrong-typed attributes via TelemetrySchemaValidator.validateEventAttrs and telemetry.emit()', () => {
    const res = TelemetrySchemaValidator.validateEventAttrs(checkoutStarted.schema, {
      orderId: 'ord-99',
      currency: 'GBP', // invalid enum value
      total: 149.5,
      couponApplied: true,
      scheduledAt: '2026-11-28T10:00:00Z',
      extraHack: 'should-be-stripped',
    });
    expect(res.attrs).toEqual({
      orderId: 'ord-99',
      total: 149.5,
      couponApplied: true,
      scheduledAt: '2026-11-28T10:00:00Z',
    });
    expect(res.droppedKeys).toContain('extraHack');
    expect(res.droppedKeys).toContain('currency');
    expect(res.missingRequired).toContain('currency');

    const emitted: Array<{ name: string; stage: string; attrs: Record<string, unknown> }> = [];
    const handle = new TelemetryHandle(
      (ev) => emitted.push({ name: ev.name, stage: ev.stage, attrs: ev.attrs }),
      { projectId: 'shop', route: '/checkout', tile: { name: 'checkoutForm', brand: 'shop' } },
    );
    // Runtime cast simulates untrusted/extra fields passed alongside typed payload
    handle.emit(checkoutStarted, {
      orderId: 'ord-100',
      currency: 'USD',
      total: 42.25,
      couponApplied: false,
      ...({ undeclaredSecret: 'drop-me' } as Record<string, unknown>),
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].name).toBe('checkout.started');
    expect(emitted[0].stage).toBe('client');
    expect(emitted[0].attrs).toEqual({
      orderId: 'ord-100',
      currency: 'USD',
      total: 42.25,
      couponApplied: false,
    });
  });
});

describe('@mosetta/build telemetry .events.ts extraction', () => {
  it('skips .events.ts in client discovery and extracts schemas via describeTelemetryEvents', async ({ onTestFinished }) => {
    const fileSystem = new NodeFileSystem();
    const fixtureDir = path.resolve(import.meta.dirname, '..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-events-palette-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const eventsFile = path.join(fixtureDir, 'telemetry/fixtures/status.events.ts');
    const namespace = '@sample/status';
    const version = '1.0.0';
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: namespace, version, exports: { './status': './status.component.tsx' } }));
    fs.writeFileSync(path.join(dir, 'status.component.tsx'), 'export default { Component: () => null };');
    fs.copyFileSync(eventsFile, path.join(dir, 'status.events.ts'));
    const clientMods = discoverModulesIn(fileSystem, { dir, namespace, version });
    expect(clientMods).toMatchObject([{ name: 'status', type: 'component', eventsFile: path.join(dir, 'status.events.ts') }]);

    const frameworkDir = frameworkDirOf(fileSystem);
    const resolver = new PackagesResolver({
      fileSystem,
      catalog: { ...scanCatalog({ fileSystem, root: fixtureDir, frameworkDir, includeDev: false, log: () => {} }), framework: frameworkResolutions() },
    });
    const engine = await createEsbuildEngine();
    const evaluate = async (code: string) => {
      const tmp = path.join(os.tmpdir(), `mosetta-events-eval-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
      fs.writeFileSync(tmp, code, 'utf8');
      try {
        return await import(tmp);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    };

    const described = await describeTelemetryEvents(fileSystem, eventsFile, {
      resolver,
      engine,
      evaluate,
      frameworkDir,
      sourceBase: fixtureDir,
    });
    expect(described.events).toHaveLength(1);
    expect(described.events[0].name).toBe('status.checked');
    expect(described.events[0].fields.tab.values).toEqual(['health', 'errors']);
    expect(described.events[0].fields.hasPipe.type).toBe('boolean');
  });
});
