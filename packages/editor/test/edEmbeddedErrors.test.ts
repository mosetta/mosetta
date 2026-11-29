import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  EditorConflictError,
  EditorError,
  EditorRequestError,
  EditorUnavailableError,
  EditorValidationError,
} from '../src/errors';
import {
  EmbeddedDocuments,
  EmbeddedEditorRuntime,
  EmbeddedTileNotFoundError,
  LocalTilesHolder,
} from '../src/embedded';

describe('EditorError hierarchy and EmbeddedTileNotFoundError', () => {
  it('constructs domain EditorError subclasses inheriting from AppError with expected HTTP metadata', () => {
    const validation = new EditorValidationError('Invalid field', { field: 'title' });
    expect(validation).toBeInstanceOf(EditorError);
    expect(validation).toBeInstanceOf(AppError);
    expect(AppError.isAppError(validation, 'EDITOR_VALIDATION_ERROR')).toBe(true);
    expect(validation.status).toBe(400);
    expect(validation.exposure).toBe('public');
    expect(validation.details).toEqual({ field: 'title' });

    const request502 = new EditorRequestError('Upstream failed', 502);
    expect(request502.retryable).toBe(true);
    expect(request502.status).toBe(502);

    const request400 = new EditorRequestError('Bad request', 400);
    expect(request400.retryable).toBe(false);

    const conflict = new EditorConflictError('Stale revision', { expected: 2, actual: 3 });
    expect(conflict.status).toBe(409);
    expect(AppError.isAppError(conflict, 'EDITOR_CONFLICT')).toBe(true);

    const unavailable = new EditorUnavailableError('Preview bridge offline');
    expect(unavailable.status).toBe(503);
    expect(unavailable.retryable).toBe(true);
  });

  it('returns EmbeddedTileNotFoundError from LocalTilesHolder when a tile is unregistered', async () => {
    const knownId = EmbeddedEditorRuntime.tileRef('landing', 'hero', '1.0.0');
    const missingId = EmbeddedEditorRuntime.tileRef('landing', 'missing', '1.0.0');
    const stubModule = { Component: () => null };
    const holder = new LocalTilesHolder({ [knownId]: stubModule });

    const hit = holder.getModule(knownId);
    expect(hit.module).toBe(stubModule);
    expect(hit.error).toBeUndefined();

    const miss = holder.getModule(missingId);
    expect(miss.module).toBeUndefined();
    expect(miss.error).toBeInstanceOf(EmbeddedTileNotFoundError);
    expect(miss.error).toBeInstanceOf(EditorError);
    expect(miss.error).toBeInstanceOf(AppError);
    expect(AppError.isAppError(miss.error, 'EMBEDDED_TILE_NOT_FOUND')).toBe(true);
    expect((miss.error as EmbeddedTileNotFoundError).moduleId).toBe(missingId);
    expect((miss.error as EmbeddedTileNotFoundError).status).toBe(404);

    const loadedMiss = await holder.loadModule(missingId);
    expect(loadedMiss.error).toBeInstanceOf(EmbeddedTileNotFoundError);
  });

  it('builds embedded catalogs and deep-clones page documents without mutating originals', () => {
    const refs = EmbeddedEditorRuntime.editorRefsFor('0.0.95');
    expect(refs.canvas).toBe('_ns_mosetta-editor_t_component_n_canvas_v_0_0_95');
    expect(refs.tree).toBe('_ns_mosetta-editor_t_component_n_treeView_v_0_0_95');
    expect(refs.bridge).toBe('_ns_mosetta-editor_t_component_n_previewBridge_v_0_0_95');

    const bundle = EmbeddedEditorRuntime.buildCatalog({
      palette: { brand: 'demo', version: '1.2.3', title: 'Demo Palette', description: 'Sample' },
      tiles: [{ name: 'hero', component: { default: () => null } }],
      editorRefs: refs,
      editorModules: { canvas: 'C', treeView: 'T', previewBridge: 'B' },
    });

    expect(bundle.catalog).toHaveLength(1);
    expect(bundle.catalog[0].id).toBe('_ns_demo_t_component_n_hero_v_1_2_3');
    expect(bundle.distributions[0].id).toBe('_ns_demo_t_distribution_n_demo_v_1_2_3');
    expect(bundle.modules[refs.canvas]).toBe('C');

    const source = { nested: { title: 'a' } };
    const cloned = EmbeddedDocuments.clone(source);
    cloned.nested.title = 'b';
    expect(source.nested.title).toBe('a');
  });
});
