import { ScaffoldValidationError } from './errors';
import { TileServerTemplates } from './templates/tileServerTemplates';
import type { ITileRenderConfig } from './templates/tileServerTemplates';
import { TileUiTemplates } from './templates/tileUiTemplates';
import { ScaffoldNames } from './validation';

export interface IScaffoldTileOptions {
  readonly name: string;
  readonly brand?: string;
  readonly ui?: boolean;
  readonly settings?: boolean;
  readonly server?: boolean;
  readonly styles?: boolean;
  readonly description?: string;
}

function humanizeTileName(name: string): string {
  const spaced = ScaffoldNames.toKebabCase(name).replace(/-/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Generates portable Mosetta tile files (component, settings, server action, styles). */
export class TileScaffold {
  generate(options: IScaffoldTileOptions): Map<string, string> {
    const config = this.resolveConfig(options);
    const dir = `tiles/${config.name}`;
    const files = new Map<string, string>();

    if (config.settings) {
      files.set(`${dir}/${config.name}.settings.ts`, TileServerTemplates.renderSettingsFile(config));
    }

    if (config.server) {
      files.set(`${dir}/${config.name}Common.ts`, TileServerTemplates.renderCommonFile(config));
      files.set(`${dir}/${config.name}.server.ts`, TileServerTemplates.renderServerFile(config));
    }

    if (config.ui) {
      files.set(`${dir}/${config.name}.component.tsx`, TileUiTemplates.renderComponentFile(config));
    }

    if (config.ui && config.styles) {
      files.set(`${dir}/${config.name}.styles.css`, TileUiTemplates.renderStylesFile(config));
    }

    return files;
  }

  private resolveConfig(options: IScaffoldTileOptions): ITileRenderConfig {
    const nameCheck = ScaffoldNames.validateTileName(options.name);
    if (!nameCheck.ok) {
      throw new ScaffoldValidationError(nameCheck.error, 'name');
    }

    if (options.brand !== undefined) {
      const brandCheck = ScaffoldNames.validateBrandName(options.brand);
      if (!brandCheck.ok) {
        throw new ScaffoldValidationError(brandCheck.error, 'brand');
      }
    }

    const ui = options.ui ?? true;
    const settings = options.settings ?? true;
    const server = options.server ?? false;
    const styles = options.styles ?? true;

    if (!ui && !server) {
      throw new ScaffoldValidationError(
        'Tile scaffold requires at least one of "ui" or "server" to be enabled.',
        'ui',
      );
    }

    const name = nameCheck.name;
    const title = humanizeTileName(name);
    return {
      name,
      pascal: ScaffoldNames.toPascalCase(name),
      kebab: ScaffoldNames.toKebabCase(name),
      title,
      description: options.description?.trim() || `${title} tile`,
      ui,
      settings,
      server,
      styles,
    };
  }
}

const defaultTileScaffold = new TileScaffold();

/** @deprecated Use `new TileScaffold().generate(...)` instead. */
export function scaffoldTile(options: IScaffoldTileOptions): Map<string, string> {
  return defaultTileScaffold.generate(options);
}
