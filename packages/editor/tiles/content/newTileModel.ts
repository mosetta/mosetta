// Domain model and dev-server client for scaffolding new tiles in the local workbench.
import { useEffect, useState } from 'react';
import { useHostDescription, type IProjectInfo } from '../workbench/projectInfo';

export const DEV_INFO_PATH = '/__mosetta__/dev/info';
export const TILE_NAME_RE = /^[a-z][A-Za-z0-9]*$/;

export type TTilePreset = 'ui' | 'interactive' | 'fullstack';

export interface INewTileDraft {
  readonly name: string;
  readonly ui: boolean;
  readonly settings: boolean;
  readonly server: boolean;
  readonly styles: boolean;
}

export interface IDevTileCreator {
  readonly endpoint: string;
  readonly projectRoot: string | null;
}

export interface ICreatedTile {
  readonly name: string;
  readonly files: readonly string[];
  readonly primaryRelative: string | null;
  readonly primaryAbsolute: string | null;
}

export const TILE_PRESETS: readonly { readonly id: TTilePreset; readonly label: string }[] = [
  { id: 'ui', label: 'UI block' },
  { id: 'interactive', label: 'UI + Settings' },
  { id: 'fullstack', label: 'Full-stack + SQLite' },
];

const readObject = (value: unknown): Record<string, unknown> | null => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
);

const readString = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

const readStringArray = (value: unknown): string[] | null => {
  if (!Array.isArray(value)) return null;
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return items.length > 0 ? items : null;
};

const isAbsolutePath = (filePath: string): boolean => filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath);

const joinProjectPath = (root: string, relativePath: string): string => {
  const cleanRoot = root.replace(/[\\/]+$/, '');
  const cleanRel = relativePath.replace(/^[\\/]+/, '');
  return `${cleanRoot}/${cleanRel}`;
};

const pickPrimaryFile = (files: readonly string[]): string | null => files.find((f) => f.endsWith('.component.tsx'))
  ?? files.find((f) => f.endsWith('.server.ts'))
  ?? files[0]
  ?? null;

/** Pure validation, preset, file-plan, and response-parsing rules for the New Tile dialog. */
export class NewTileModel {
  /** Local dev-server tile scaffolding is only advertised when signed in via the local dev runtime. */
  static supportsDevTileCreator(info: Pick<IProjectInfo, 'signedIn'> | null): boolean {
    return info?.signedIn?.via === 'local';
  }

  static presetDraftOf(preset: TTilePreset, currentName: string): INewTileDraft {
    switch (preset) {
      case 'ui':
        return { name: currentName, ui: true, settings: false, server: false, styles: true };
      case 'interactive':
        return { name: currentName, ui: true, settings: true, server: false, styles: true };
      case 'fullstack':
        return { name: currentName, ui: true, settings: true, server: true, styles: true };
    }
  }

  static validate(draft: INewTileDraft): string | null {
    const name = draft.name.trim();
    if (!name) return 'Enter a tile name (e.g. pricingCard).';
    if (!TILE_NAME_RE.test(name)) {
      return 'Start with a lowercase letter and use only letters and digits (e.g. pricingCard).';
    }
    if (!draft.ui && !draft.server) {
      return 'Select at least React UI or Server Action + SQLite.';
    }
    return null;
  }

  static plannedFilesOf(draft: INewTileDraft): string[] {
    const name = draft.name.trim();
    if (!TILE_NAME_RE.test(name) || (!draft.ui && !draft.server)) return [];
    const dir = `tiles/${name}`;
    const files: string[] = [];
    if (draft.ui) files.push(`${dir}/${name}.component.tsx`);
    if (draft.settings) files.push(`${dir}/${name}.settings.ts`);
    if (draft.server) {
      files.push(`${dir}/${name}Common.ts`);
      files.push(`${dir}/${name}.server.ts`);
    }
    if (draft.ui && draft.styles) files.push(`${dir}/${name}.styles.css`);
    return files;
  }

  static vscodeFileHref(absolutePath: string): string {
    const normalized = absolutePath.replace(/\\/g, '/').replace(/^\/+/, '');
    return `vscode://file/${encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
  }

  static activePresetOf(draft: INewTileDraft): TTilePreset | null {
    for (const preset of TILE_PRESETS) {
      const sample = NewTileModel.presetDraftOf(preset.id, draft.name);
      if (sample.ui === draft.ui && sample.settings === draft.settings && sample.server === draft.server && sample.styles === draft.styles) {
        return preset.id;
      }
    }
    return null;
  }

  static extractErrorMessage(body: unknown, status: number, tileName: string): string {
    const obj = readObject(body);
    const nestedError = readObject(obj?.error);
    const message = readString(nestedError?.message) ?? readString(obj?.error) ?? readString(obj?.message);
    if (message) return message;
    if (status === 409) return `Tile "${tileName}" already exists.`;
    if (status === 400) return 'Invalid tile configuration.';
    return `Could not create tile (HTTP ${status}).`;
  }

  static parseCreatedTile(body: unknown, draft: INewTileDraft, creator: IDevTileCreator): ICreatedTile {
    const trimmedName = draft.name.trim();
    const effectiveStyles = draft.ui && draft.styles;
    const obj = readObject(body);
    const createdFiles = readStringArray(obj?.files) ?? NewTileModel.plannedFilesOf({ ...draft, name: trimmedName, styles: effectiveStyles });
    const projectRoot = readString(obj?.projectRoot) ?? creator.projectRoot;
    const primaryFromResponse = readString(obj?.primaryFile);
    const primaryRelative = pickPrimaryFile(createdFiles);
    const primaryAbsolute = NewTileModel.resolveAbsolutePrimary(primaryFromResponse, primaryRelative, projectRoot);
    return { name: trimmedName, files: createdFiles, primaryRelative, primaryAbsolute };
  }

  private static resolveAbsolutePrimary(fromResponse: string | null, relative: string | null, projectRoot: string | null): string | null {
    if (fromResponse && isAbsolutePath(fromResponse)) return fromResponse;
    if (relative && isAbsolutePath(relative)) return relative;
    if (relative && projectRoot) return joinProjectPath(projectRoot, relative);
    return null;
  }
}

export type TCreateTileOutcome
  = | { readonly ok: true; readonly created: ICreatedTile }
  | { readonly ok: false; readonly message: string };

/** Client for discovering the local dev tile-scaffolding endpoint and creating new tiles. */
export class DevTileCreatorClient {
  private cached: Promise<IDevTileCreator | null> | null = null;

  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  discover(): Promise<IDevTileCreator | null> {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return Promise.resolve(null);
    this.cached ??= this.fetchImpl(DEV_INFO_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(async (res): Promise<IDevTileCreator | null> => {
        if (!res.ok) return null;
        const body = readObject(await res.json().catch(() => null));
        const devTools = readObject(body?.devTools);
        const endpoint = readString(devTools?.createTile);
        if (!endpoint || !endpoint.startsWith('/') || endpoint.startsWith('//')) return null;
        return { endpoint, projectRoot: readString(devTools?.projectRoot) };
      })
      .catch(() => null);
    return this.cached;
  }

  async createTile(creator: IDevTileCreator, draft: INewTileDraft): Promise<TCreateTileOutcome> {
    const trimmedName = draft.name.trim();
    const res = await this.fetchImpl(creator.endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        name: trimmedName,
        ui: draft.ui,
        settings: draft.settings,
        server: draft.server,
        styles: draft.ui && draft.styles,
      }),
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, message: NewTileModel.extractErrorMessage(body, res.status, trimmedName) };
    return { ok: true, created: NewTileModel.parseCreatedTile(body, draft, creator) };
  }
}

export const devTileCreatorClient = new DevTileCreatorClient();

export function useDevTileCreator(): IDevTileCreator | null {
  const { info, known } = useHostDescription();
  const supported = known && NewTileModel.supportsDevTileCreator(info);
  const [creator, setCreator] = useState<IDevTileCreator | null>(null);
  useEffect(() => {
    if (!supported) {
      setCreator(null);
      return;
    }
    let alive = true;
    void devTileCreatorClient.discover().then((found) => {
      if (alive) setCreator(found);
    });
    return () => {
      alive = false;
    };
  }, [supported]);
  return creator;
}
