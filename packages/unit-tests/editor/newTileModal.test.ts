import { describe, expect, it } from 'vitest';
import {
  plannedFilesOf,
  presetDraftOf,
  TILE_NAME_RE,
  validateNewTileDraft,
  vscodeFileHref,
} from '../../editor/tiles/content/newTileModal';

describe('newTileModal helpers', () => {
  describe('presetDraftOf', () => {
    it('builds the ui preset while preserving currentName', () => {
      expect(presetDraftOf('ui', 'pricingCard')).toEqual({
        name: 'pricingCard',
        ui: true,
        settings: false,
        server: false,
        styles: true,
      });
    });

    it('builds the interactive preset with ui, settings, and styles', () => {
      expect(presetDraftOf('interactive', 'heroBanner')).toEqual({
        name: 'heroBanner',
        ui: true,
        settings: true,
        server: false,
        styles: true,
      });
    });

    it('builds the fullstack preset with all options enabled', () => {
      expect(presetDraftOf('fullstack', 'guestbook')).toEqual({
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
      expect(plannedFilesOf(presetDraftOf('ui', 'pricingCard'))).toEqual([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.styles.css',
      ]);
    });

    it('lists component, settings, and styles for an interactive tile', () => {
      expect(plannedFilesOf(presetDraftOf('interactive', 'pricingCard'))).toEqual([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.settings.ts',
        'tiles/pricingCard/pricingCard.styles.css',
      ]);
    });

    it('lists all files in order for a fullstack tile', () => {
      expect(plannedFilesOf(presetDraftOf('fullstack', 'pricingCard'))).toEqual([
        'tiles/pricingCard/pricingCard.component.tsx',
        'tiles/pricingCard/pricingCard.settings.ts',
        'tiles/pricingCard/pricingCardCommon.ts',
        'tiles/pricingCard/pricingCard.server.ts',
        'tiles/pricingCard/pricingCard.styles.css',
      ]);
    });

    it('lists server files without styles for a server-only tile', () => {
      expect(plannedFilesOf({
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
      expect(plannedFilesOf({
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
      expect(plannedFilesOf(presetDraftOf('ui', ''))).toEqual([]);
      expect(plannedFilesOf(presetDraftOf('ui', 'PricingCard'))).toEqual([]);
      expect(plannedFilesOf(presetDraftOf('ui', 'pricing-card'))).toEqual([]);
      expect(plannedFilesOf({
        name: 'pricingCard',
        ui: false,
        settings: true,
        server: false,
        styles: true,
      })).toEqual([]);
    });
  });

  describe('validateNewTileDraft', () => {
    it('accepts valid lowerCamelCase names with ui or server selected', () => {
      expect(TILE_NAME_RE.test('pricingCard')).toBe(true);
      expect(TILE_NAME_RE.test('a1')).toBe(true);
      expect(validateNewTileDraft(presetDraftOf('ui', 'pricingCard'))).toBeNull();
      expect(validateNewTileDraft({
        name: 'jobsWorker2',
        ui: false,
        settings: false,
        server: true,
        styles: false,
      })).toBeNull();
    });

    it('rejects empty, uppercase-leading, kebab-case, and snake_case names', () => {
      expect(validateNewTileDraft(presetDraftOf('ui', ''))).toBeTruthy();
      expect(validateNewTileDraft(presetDraftOf('ui', '   '))).toBeTruthy();
      expect(validateNewTileDraft(presetDraftOf('ui', 'PricingCard'))).toBeTruthy();
      expect(validateNewTileDraft(presetDraftOf('ui', 'pricing-card'))).toBeTruthy();
      expect(validateNewTileDraft(presetDraftOf('ui', 'pricing_card'))).toBeTruthy();
      expect(validateNewTileDraft(presetDraftOf('ui', '1card'))).toBeTruthy();
    });

    it('rejects drafts with neither ui nor server enabled', () => {
      expect(validateNewTileDraft({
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
      expect(vscodeFileHref('/Users/dev/site/tiles/pricingCard/pricingCard.component.tsx')).toBe(
        'vscode://file/Users/dev/site/tiles/pricingCard/pricingCard.component.tsx',
      );
    });

    it('encodes spaces and special characters and normalizes Windows separators', () => {
      expect(vscodeFileHref('/Users/dev/my site/tiles/card#1/card.component.tsx')).toBe(
        'vscode://file/Users/dev/my%20site/tiles/card%231/card.component.tsx',
      );
      expect(vscodeFileHref('C:\\Users\\dev\\my site\\tiles\\card\\card.component.tsx')).toBe(
        'vscode://file/C:/Users/dev/my%20site/tiles/card/card.component.tsx',
      );
    });
  });
});
