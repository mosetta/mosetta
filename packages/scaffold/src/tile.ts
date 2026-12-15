import { Errors } from '@mosetta/core';
import { TileServerTemplates } from './templates/tileServerTemplates';
import type { ITileRenderConfig } from './templates/tileServerTemplates';
import { TileTestTemplates } from './templates/tileTestTemplates';
import { TileUiTemplates } from './templates/tileUiTemplates';
import { ScaffoldValidationError } from './errors';
import { ScaffoldNames } from './validation';

export interface IScaffoldTileOptions {
  readonly name: string;
  readonly ui?: boolean;
  readonly settings?: boolean;
  readonly server?: boolean;
  readonly styles?: boolean;
  readonly description?: string;
  /** Adds `tests/<name>.test.ts` on `@mosetta/testing` beside the tile (off unless asked). */
  readonly withTest?: boolean;
}

export interface IRegisterPackageExportResult {
  readonly updated: boolean;
  readonly text: string;
}

function humanizeTileName(name: string): string {
  const spaced = ScaffoldNames.toKebabCase(name).replace(/-/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function wildcardTargetMatches(target: unknown, capture: string, targetPath: string): boolean {
  if (typeof target === 'string') {
    return target.includes('*') && target.replaceAll('*', capture) === targetPath;
  }
  if (!isPlainObject(target)) return false;
  const keys = Object.keys(target);
  if (keys.some((k) => k.startsWith('mosetta:'))) {
    return keys.some((k) => {
      if (!k.startsWith('mosetta:') && k !== 'default') return false;
      const val = target[k];
      return typeof val === 'string' && val.includes('*') && val.replaceAll('*', capture) === targetPath;
    });
  }
  return typeof target.default === 'string'
    && target.default.includes('*')
    && target.default.replaceAll('*', capture) === targetPath;
}

function wildcardCoversTile(exportsObj: Record<string, unknown>, exportKey: string, targetPath: string): boolean {
  for (const [keyPattern, target] of Object.entries(exportsObj)) {
    if (!keyPattern.startsWith('./') || !keyPattern.includes('*') || target === null) continue;
    const starIdx = keyPattern.indexOf('*');
    const prefix = keyPattern.slice(0, starIdx);
    const suffix = keyPattern.slice(starIdx + 1);
    if (!exportKey.startsWith(prefix) || !exportKey.endsWith(suffix)) continue;
    if (exportKey.length <= prefix.length + suffix.length) continue;
    const capture = exportKey.slice(prefix.length, exportKey.length - suffix.length);
    if (wildcardTargetMatches(target, capture, targetPath)) return true;
  }
  return false;
}

/** Generates portable Mosetta tile files (component, settings, server action, styles, an optional starter test). */
export class TileScaffold {
  /**
   * Registers a scaffolded tile in `package.json#exports` unless it is already declared
   * explicitly (or covered by a matching wildcard export).
   */
  static registerPackageExport(
    packageJsonText: string,
    options: Pick<IScaffoldTileOptions, 'name' | 'ui' | 'server'>,
  ): IRegisterPackageExportResult {
    const nameCheck = ScaffoldNames.validateTileName(options.name);
    if (!nameCheck.ok) {
      throw new ScaffoldValidationError(nameCheck.error, 'name');
    }
    const ui = options.ui ?? true;
    const server = options.server ?? false;
    if (!ui && !server) {
      throw new ScaffoldValidationError(
        'Tile scaffold requires at least one of "ui" or "server" to be enabled.',
        'ui',
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(packageJsonText) as unknown;
    } catch (error) {
      const cause = Errors.toError(error);
      throw new ScaffoldValidationError(`Invalid package.json: ${cause.message}`, 'package.json');
    }
    if (!isPlainObject(parsed)) {
      throw new ScaffoldValidationError('package.json must contain a JSON object.', 'package.json');
    }

    let exportsObj: Record<string, unknown>;
    if (parsed.exports === undefined) {
      exportsObj = {};
      parsed.exports = exportsObj;
    } else if (isPlainObject(parsed.exports)) {
      exportsObj = parsed.exports;
    } else {
      throw new ScaffoldValidationError('package.json "exports" must be a JSON object.', 'exports');
    }

    const name = nameCheck.name;
    const exportKey = `./${name}`;
    const entryPath = ui ? `./tiles/${name}/${name}.component.tsx` : `./tiles/${name}/${name}.server.ts`;

    if (Object.hasOwn(exportsObj, exportKey) || wildcardCoversTile(exportsObj, exportKey, entryPath)) {
      return { updated: false, text: packageJsonText };
    }

    exportsObj[exportKey] = entryPath;
    return { updated: true, text: `${JSON.stringify(parsed, null, 2)}\n` };
  }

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

    if (options.withTest === true) {
      files.set(`tests/${config.name}.test.ts`, TileTestTemplates.renderTestFile(config));
    }

    return files;
  }

  private resolveConfig(options: IScaffoldTileOptions): ITileRenderConfig {
    const nameCheck = ScaffoldNames.validateTileName(options.name);
    if (!nameCheck.ok) {
      throw new ScaffoldValidationError(nameCheck.error, 'name');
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
