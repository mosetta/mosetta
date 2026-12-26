import path from 'node:path';
import { DEV_ARCHIVE_MEDIA_DIR, readInstalledDevArchive } from './devArchiveImport';
import type { IDevEnv, IDevRuntimeOptions } from './devServerTypes';
import { createDiskFetcher } from './diskFetcher';
import type { IFetcher } from './diskFetcher';

function appWithArchivedConfig(app: IFetcher, archive: IFetcher): IFetcher {
  return {
    async fetch(input, init) {
      const request = new Request(input, init);
      if (request.method !== 'GET' || new URL(request.url).pathname !== '/config.json') return app.fetch(request);
      const fragment = await archive.fetch(request);
      if (fragment.status === 404) return app.fetch(request);
      if (!fragment.ok) return fragment;
      const original = await app.fetch(request);
      type TConfig = { readonly cache?: object };
      const defaults = original.ok ? await original.json() as TConfig : {};
      const restored = await fragment.json() as TConfig;
      return Response.json({
        ...defaults,
        ...restored,
        ...(restored.cache ? { cache: { ...defaults.cache, ...restored.cache } } : {}),
      });
    },
  };
}

export async function devContentBacking(options: IDevRuntimeOptions): Promise<{
  contentBase: string;
  databaseDir: string;
  app: IFetcher;
  contentProfile: IDevRuntimeOptions['contentProfile'];
  archiveBindings?: Pick<IDevEnv, 'DEV_ARCHIVE' | 'DEV_ARCHIVE_MEDIA'>;
}> {
  const { appRoot, contentProfile, twin } = options;
  const app = createDiskFetcher(appRoot);
  if (twin) {
    const { contentBase, databaseDir, profileStateDir } = twin.synced.workspace;
    return {
      contentBase,
      databaseDir,
      app: appWithArchivedConfig(app, createDiskFetcher(contentBase)),
      contentProfile: contentProfile ? { ...contentProfile, stateDir: profileStateDir } : null,
    };
  }
  const archived = await readInstalledDevArchive(contentProfile?.stateDir);
  if (!archived || !contentProfile) {
    return {
      contentBase: options.contentRoot ?? appRoot,
      databaseDir: options.databaseDir ?? path.join(appRoot, '.mosetta', 'database'),
      app,
      contentProfile,
    };
  }
  const contentBase = archived.directory;
  return {
    contentBase,
    databaseDir: path.join(contentBase, 'database'),
    app: appWithArchivedConfig(app, createDiskFetcher(contentBase)),
    contentProfile: { ...contentProfile, stateDir: path.join(contentBase, 'profile') },
    archiveBindings: {
      DEV_ARCHIVE: archived.metadata,
      DEV_ARCHIVE_MEDIA: createDiskFetcher(path.join(contentBase, DEV_ARCHIVE_MEDIA_DIR)),
    },
  };
}
