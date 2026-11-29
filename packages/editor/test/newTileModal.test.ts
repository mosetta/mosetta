import { describe, expect, it } from 'vitest';
import { NewTileModel, TILE_NAME_RE } from '../tiles/content/newTileModel';

describe('newTileModal helpers', () => {
  describe('presetDraftOf', () => {
    it('builds the ui preset while preserving currentName', () => {
      expect(NewTileModel.presetDraftOf('ui', 'pricingCard')).toEqual({
        name: 'pricingCard',
        ui: true,
        settings: false,
        server: false,
        styles: true,
      });
    });

    it('builds the interactive preset with ui, settings, and styles', () => {
      expect(NewTileModel.presetDraftOf('interactive', 'heroBanner')).toEqual({
        name: 'heroBanner',
        ui: true,
        settings: true,
        server: false,
        styles: true,
      });
    });

    it('builds the fullstack preset with all options enabled', () => {
      expect(NewTileModel.presetDraftOf('fullstack', 'guestbook')).toEqual({
        name: 'guestbook',
        ui: true,
        settings: true,
        server: true,
        styles: true,
      });
    });
  });

  describe('plannedFilesOf', () => {
    it('lists component and styles for a ui-only tile', () => {
      expect(NewTileModel.plannedFilesOf(NewTileModel.presetDraftOf('ui', 'pricingCard'))).toEqual([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.styles.css',
      ]);
    });

    it('lists component, settings, and styles for an interactive tile', () => {
      expect(NewTileModel.plannedFilesOf(NewTileModel.presetDraftOf('interactive', 'pricingCard'))).toEqual([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.settings.ts',
        'tiles/pricingCard/pricingCard.styles.css',
      ]);
    });

    it('lists all files in order for a fullstack tile', () => {
      expect(NewTileModel.plannedFilesOf(NewTileModel.presetDraftOf('fullstack', 'pricingCard'))).toEqual([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.settings.ts',
        'tiles/pricingCard/pricingCardCommon.ts',
        'tiles/pricingCard/pricingCard.server.ts',
        'tiles/pricingCard/pricingCard.styles.css',
      ]);
    });

    it('lists server files without styles for a server-only tile', () => {
      expect(NewTileModel.plannedFilesOf({
        name: 'webhookApi',
        ui: false,
        settings: false,
        server: true,
        styles: true,
      })).toEqual([
        'tiles/webhookApi/webhookApiCommon.ts',
        'tiles/webhookApi/webhookApi.server.ts',
      ]);
    });

    it('omits styles when styles is false', () => {
      expect(NewTileModel.plannedFilesOf({
        name: 'badge',
        ui: true,
        settings: false,
        server: false,
        styles: false,
      })).toEqual([
        'tiles/badge/badge.component.tsx',
      ]);
    });

    it('returns an empty list when name is invalid or both ui and server are false', () => {
      expect(NewTileModel.plannedFilesOf(NewTileModel.presetDraftOf('ui', ''))).toEqual([]);
      expect(NewTileModel.plannedFilesOf(NewTileModel.presetDraftOf('ui', 'PricingCard'))).toEqual([]);
      expect(NewTileModel.plannedFilesOf(NewTileModel.presetDraftOf('ui', 'pricing-card'))).toEqual([]);
      expect(NewTileModel.plannedFilesOf({
        name: 'pricingCard',
        ui: false,
        settings: true,
        server: false,
        styles: true,
      })).toEqual([]);
    });
  });

  describe('validate', () => {
    it('accepts valid lowerCamelCase names with ui or server selected', () => {
      expect(TILE_NAME_RE.test('pricingCard')).toBe(true);
      expect(TILE_NAME_RE.test('a1')).toBe(true);
      expect(NewTileModel.validate(NewTileModel.presetDraftOf('ui', 'pricingCard'))).toBeNull();
      expect(NewTileModel.validate({
        name: 'jobsWorker2',
        ui: false,
        settings: false,
        server: true,
        styles: false,
      })).toBeNull();
    });

    it('rejects empty, uppercase-leading, kebab-case, and snake_case names', () => {
      expect(NewTileModel.validate(NewTileModel.presetDraftOf('ui', ''))).toBeTruthy();
      expect(NewTileModel.validate(NewTileModel.presetDraftOf('ui', '   '))).toBeTruthy();
      expect(NewTileModel.validate(NewTileModel.presetDraftOf('ui', 'PricingCard'))).toBeTruthy();
      expect(NewTileModel.validate(NewTileModel.presetDraftOf('ui', 'pricing-card'))).toBeTruthy();
      expect(NewTileModel.validate(NewTileModel.presetDraftOf('ui', 'pricing_card'))).toBeTruthy();
      expect(NewTileModel.validate(NewTileModel.presetDraftOf('ui', '1card'))).toBeTruthy();
    });

    it('rejects drafts with neither ui nor server enabled', () => {
      expect(NewTileModel.validate({
        name: 'pricingCard',
        ui: false,
        settings: true,
        server: false,
        styles: true,
      })).toBeTruthy();
    });
  });

  describe('vscodeFileHref', () => {
    it('builds a clean vscode://file URL for POSIX paths', () => {
      expect(NewTileModel.vscodeFileHref('/Users/dev/site/tiles/pricingCard/pricingCard.component.tsx')).toBe(
        'vscode://file/Users/dev/site/tiles/pricingCard/pricingCard.component.tsx',
      );
    });

    it('encodes spaces and special characters and normalizes Windows separators', () => {
      expect(NewTileModel.vscodeFileHref('/Users/dev/my site/tiles/card#1/card.component.tsx')).toBe(
        'vscode://file/Users/dev/my%20site/tiles/card%231/card.component.tsx',
      );
      expect(NewTileModel.vscodeFileHref('C:\\Users\\dev\\my site\\tiles\\card\\card.component.tsx')).toBe(
        'vscode://file/C:/Users/dev/my%20site/tiles/card/card.component.tsx',
      );
    });
  });
});
