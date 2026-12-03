import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
import { cssScopeClass } from '@mosetta/core/naming';
import { parseReference, tileScopeClass } from '../src/utils/tileReference';
import {
  defineComponentSide,
  defineEditorSide,
  defineFallbackSide,
  defineRootComponentSide,
  markInternalTile,
} from '../src/utils/definers';
import { previewSlots, slotKey } from '../src/utils/previewSlots';
import { ReactBindingError } from '../src/errors';

describe('tileReference helpers', () => {
  it('parses canonical and shorthand tile references and composes matching CSS scope classes', () => {
    const fullRef = '@mosetta/ui-kit-react@1.2.3/forms/heading/component';
    const shortRef = '@mosetta/ui-kit-react@1.2.3/forms/heading';
    const parsedFull = parseReference(fullRef);
    const parsedShort = parseReference(shortRef);

    expect(parsedFull).toEqual({
      namespace: '@mosetta/ui-kit-react',
      type: 'component',
      name: 'forms/heading',
      version: '1.2.3',
    });
    expect(parsedShort).toEqual(parsedFull);

    const expectedClass = cssScopeClass(fullRef);
    expect(expectedClass).toMatch(/^m-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/);
    expect(tileScopeClass(parsedFull)).toBe(expectedClass);
    expect(tileScopeClass(shortRef)).toBe(expectedClass);
    expect(tileScopeClass(fullRef)).toBe(expectedClass);
  });

  it('throws ReactBindingError for invalid tile references', () => {
    let caught: unknown;
    try {
      parseReference('not-a-valid-reference');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ReactBindingError);
    expect(AppError.isAppError(caught, 'REACT_INVALID_TILE_REFERENCE')).toBe(true);
  });
});

describe('tile side definers', () => {
  it('preserve object identity across defineComponentSide, defineRootComponentSide, defineEditorSide, defineFallbackSide, and markInternalTile', () => {
    function Sample() {
      return null;
    }
    const component = { Component: Sample, defaultSettings: () => ({ title: 'Hi' }) };
    const editor = { Component: Sample, preview: 'self' as const };
    const fallback = { Component: Sample, defaultSettings: () => ({}) };
    const root = {
      Component: Sample,
      mount: () => ({ render: () => {}, unmount: () => {} }),
    };

    expect(defineComponentSide(component)).toBe(component);
    expect(defineEditorSide(editor)).toBe(editor);
    expect(defineFallbackSide(fallback)).toBe(fallback);
    expect(defineRootComponentSide(root)).toBe(root);
    expect(markInternalTile(component)).toBe(component);
  });
});

describe('previewSlots registry', () => {
  it('formats slot keys, tracks slot registrations, and protects newer re-registrations on unregister', () => {
    expect(slotKey('hero', 'default')).toBe('hero:default');
    expect(previewSlots.neverArmed()).toBe(false);

    const onDecl = vi.fn();
    const stopDecl = previewSlots.subscribe(onDecl);

    const first = { ownerId: 'n1', slot: 'default', max: 'many' as const, min: 0, filled: 1 };
    const second = { ownerId: 'n1', slot: 'default', max: 'many' as const, min: 0, filled: 2 };

    const unregisterFirst = previewSlots.register(first);
    expect(previewSlots.list()).toContainEqual(first);
    const unregisterSecond = previewSlots.register(second);
    // Unregistering the superseded first entry must NOT remove the newer entry
    unregisterFirst();
    expect(previewSlots.list()).toContainEqual(second);
    unregisterSecond();
    expect(previewSlots.list().find((d) => d.ownerId === 'n1')).toBeUndefined();
    expect(onDecl).toHaveBeenCalled();

    stopDecl();
  });
});
