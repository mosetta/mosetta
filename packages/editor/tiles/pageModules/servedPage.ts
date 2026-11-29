// Served-page module grouping and byte-weight summation, re-exporting parser & rules helpers.
import { compareVersions } from '@mosetta/content';
import { ServedPageParser } from './servedPageParser';
import type { IFontFace, ILoadedFont, IServedFile, TFileKind } from './servedPageParser';
import {
  BUILT_IN_RULES,
  ServedPageRules,
  describeRule,
  nextOrder,
  ordered,
  pageRulesOf,
  readToolState,
  shareHue,
  versionsOf,
  withRule,
  writeToolState,
} from './servedPageRules';
import type { IOrder, IOrderRowsOptions, IVersionRule } from './servedPageRules';

export {
  BUILT_IN_RULES,
  ServedPageParser,
  ServedPageRules,
  describeRule,
  nextOrder,
  ordered,
  pageRulesOf,
  readToolState,
  shareHue,
  versionsOf,
  withRule,
  writeToolState,
};
export type { IFontFace, ILoadedFont, IOrder, IOrderRowsOptions, IServedFile, IVersionRule, TFileKind };

export interface ICatalogItem {
  readonly id: string;
  readonly reference: {
    readonly type?: string;
    readonly namespace?: string;
    readonly name?: string;
    readonly version?: string;
    readonly specifier?: string;
  };
  readonly dependencies?: readonly string[];
}

export interface IDependencyEdge {
  readonly id: string;
  readonly label: string;
  readonly asked: string;
  readonly given: string | null;
  readonly crossed: boolean;
  readonly lower: boolean;
  readonly loadedId: string | null;
}

export interface IModuleRow {
  readonly id: string;
  readonly kind: 'block' | 'package';
  readonly title: string;
  readonly version: string;
  readonly files: readonly IServedFile[];
  readonly dependencies: readonly IDependencyEdge[];
}

export interface IPackageGroup {
  readonly key: string;
  readonly kind: 'distribution' | 'package';
  readonly name: string;
  readonly version: string;
  readonly modules: readonly IModuleRow[];
}

export interface IPageModules {
  readonly groups: readonly IPackageGroup[];
  readonly byId: ReadonlyMap<string, IModuleRow>;
  readonly assets: readonly IServedFile[];
}

export interface IFileSize {
  readonly bytes: number;
  readonly gzip: number | null;
}

export interface IWeight {
  readonly count: number;
  readonly bytes: number;
  readonly gzip: number | null;
}

const PACKAGE_PREFIX = '_ns_package_t_package_n_';
const MODULE_ID_RE = /^_ns_(.+?)_t_([a-z][A-Za-z0-9]*)_n_(.+)_v_([A-Za-z0-9_]+)$/;

/** Groups served page files into package/module trees and sums raw and gzipped byte weights. */
export class ServedPageAnalyzer {
  static packageNameOf(specifier: string): string {
    const parts = specifier.split('/');
    return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  }

  static pageModules(files: readonly IServedFile[], catalog: ReadonlyMap<string, ICatalogItem>): IPageModules {
    const { byModule, assets } = ServedPageAnalyzer.partitionFiles(files);
    const loaded = new Map<string, string>();
    for (const id of byModule.keys()) {
      const parts = ServedPageAnalyzer.packagePartsOf(id);
      if (parts) loaded.set(parts.specifier, parts.version);
    }
    const groups = new Map<string, { key: string; kind: 'distribution' | 'package'; name: string; version: string; modules: IModuleRow[] }>();
    const byId = new Map<string, IModuleRow>();
    for (const [id, own] of byModule) {
      const row = ServedPageAnalyzer.buildModuleRow({ id, own, catalog, loaded });
      byId.set(id, row);
      const { key, kind, name } = ServedPageAnalyzer.groupIdentityOf(id, row);
      const group = groups.get(key) ?? { key, kind, name, version: row.version, modules: [] };
      group.modules.push(row);
      groups.set(key, group);
    }
    const all = [...groups.values()];
    return {
      groups: [...all.filter((g) => g.kind === 'distribution'), ...all.filter((g) => g.kind === 'package')],
      byId,
      assets,
    };
  }

  static isText(file: IServedFile): boolean {
    return file.kind === 'js' || file.kind === 'css' || /\.svg$/i.test(new URL(file.url).pathname);
  }

  static weightOf(files: readonly IServedFile[], sizes: ReadonlyMap<string, IFileSize>): IWeight {
    let bytes = 0;
    let gzip: number | null = 0;
    let count = 0;
    for (const file of files) {
      const size = sizes.get(file.url);
      if (!size) continue;
      count += 1;
      bytes += size.bytes;
      const packed = ServedPageAnalyzer.isText(file) ? size.gzip : size.bytes;
      gzip = gzip === null || packed === null ? null : gzip + packed;
    }
    return { count, bytes, gzip };
  }

  static addWeights(a: IWeight, b: IWeight): IWeight {
    return {
      count: a.count + b.count,
      bytes: a.bytes + b.bytes,
      gzip: a.gzip === null || b.gzip === null ? null : a.gzip + b.gzip,
    };
  }

  static formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb < 100 ? kb.toFixed(1) : Math.round(kb)} KB`;
    const mb = kb / 1024;
    return `${mb < 100 ? mb.toFixed(1) : Math.round(mb)} MB`;
  }

  private static partitionFiles(files: readonly IServedFile[]): { byModule: Map<string, IServedFile[]>; assets: IServedFile[] } {
    const byModule = new Map<string, IServedFile[]>();
    const assets: IServedFile[] = [];
    for (const file of files) {
      if (file.moduleId && !/\/loader\.js$/.test(new URL(file.url).pathname)) {
        byModule.set(file.moduleId, [...(byModule.get(file.moduleId) ?? []), file]);
      } else {
        assets.push(file);
      }
    }
    return { byModule, assets };
  }

  private static packagePartsOf(id: string): { specifier: string; version: string } | null {
    if (!id.startsWith(PACKAGE_PREFIX)) return null;
    const body = id.slice(PACKAGE_PREFIX.length);
    const at = body.lastIndexOf('_v_');
    return at < 0 ? null : { specifier: body.slice(0, at), version: body.slice(at + 3) };
  }

  private static buildModuleRow(input: {
    readonly id: string;
    readonly own: readonly IServedFile[];
    readonly catalog: ReadonlyMap<string, ICatalogItem>;
    readonly loaded: ReadonlyMap<string, string>;
  }): IModuleRow {
    const { id, own, catalog, loaded } = input;
    const parts = ServedPageAnalyzer.packagePartsOf(id);
    const match = MODULE_ID_RE.exec(id);
    const version = (parts?.version ?? match?.[4] ?? '').replace(/_/g, '.');
    const labelOf = (entryId: string): string => catalog.get(entryId)?.reference.specifier
      ?? ServedPageAnalyzer.packagePartsOf(entryId)?.specifier
      ?? entryId;
    const title = parts
      ? labelOf(id)
      : match
        ? (match[2] === 'component' ? match[3] : `${match[3]} · ${match[2]}`)
        : id;
    const dependencies: IDependencyEdge[] = (catalog.get(id)?.dependencies ?? []).flatMap((dep) => {
      const depParts = ServedPageAnalyzer.packagePartsOf(dep);
      if (!depParts) return [];
      const given = loaded.get(depParts.specifier) ?? null;
      const crossed = given !== null && given !== depParts.version;
      return [{
        id: dep,
        label: labelOf(dep),
        asked: depParts.version.replace(/_/g, '.'),
        given: given === null ? null : given.replace(/_/g, '.'),
        crossed,
        lower: crossed && compareVersions(given, depParts.version) < 0,
        loadedId: given === null ? null : `${PACKAGE_PREFIX}${depParts.specifier}_v_${given}`,
      }];
    });
    return { id, kind: parts ? 'package' : 'block', title, version, files: own, dependencies };
  }

  private static groupIdentityOf(
    id: string,
    row: IModuleRow,
  ): { key: string; kind: 'distribution' | 'package'; name: string } {
    const isPkg = row.kind === 'package';
    const match = MODULE_ID_RE.exec(id);
    const name = isPkg ? ServedPageAnalyzer.packageNameOf(row.title) : match?.[1] ?? id;
    return { key: `${name}@${row.version}`, kind: isPkg ? 'package' : 'distribution', name };
  }
}

/** @deprecated Use ServedPageParser.readServedPage(...) instead. */
export function readServedPage(html: string, pageUrl: string): { files: IServedFile[]; doc: Record<string, unknown> | null } {
  return ServedPageParser.readServedPage(html, pageUrl);
}
/** @deprecated Use ServedPageParser.readStylesheet(...) instead. */
export function readStylesheet(css: string, cssUrl: string): IServedFile[] {
  return ServedPageParser.readStylesheet(css, cssUrl);
}
/** @deprecated Use ServedPageParser.readFontFaces(...) instead. */
export function readFontFaces(css: string, cssUrl: string): IFontFace[] {
  return ServedPageParser.readFontFaces(css, cssUrl);
}
/** @deprecated Use ServedPageParser.markUnusedFonts(...) instead. */
export function markUnusedFonts(files: readonly IServedFile[], faces: readonly IFontFace[], loaded: readonly ILoadedFont[]): IServedFile[] {
  return ServedPageParser.markUnusedFonts(files, faces, loaded);
}
/** @deprecated Use ServedPageAnalyzer.packageNameOf(...) instead. */
export function packageNameOf(specifier: string): string {
  return ServedPageAnalyzer.packageNameOf(specifier);
}
/** @deprecated Use ServedPageAnalyzer.pageModules(...) instead. */
export function pageModules(files: readonly IServedFile[], catalog: ReadonlyMap<string, ICatalogItem>): IPageModules {
  return ServedPageAnalyzer.pageModules(files, catalog);
}
/** @deprecated Use ServedPageAnalyzer.isText(...) instead. */
export function isText(file: IServedFile): boolean {
  return ServedPageAnalyzer.isText(file);
}
/** @deprecated Use ServedPageAnalyzer.weightOf(...) instead. */
export function weightOf(files: readonly IServedFile[], sizes: ReadonlyMap<string, IFileSize>): IWeight {
  return ServedPageAnalyzer.weightOf(files, sizes);
}
/** @deprecated Use ServedPageAnalyzer.addWeights(...) instead. */
export function addWeights(a: IWeight, b: IWeight): IWeight {
  return ServedPageAnalyzer.addWeights(a, b);
}
/** @deprecated Use ServedPageAnalyzer.formatBytes(...) instead. */
export function formatBytes(bytes: number): string {
  return ServedPageAnalyzer.formatBytes(bytes);
}
