import fs from 'node:fs/promises';
import path from 'node:path';
import { planDevSiteArchive } from '@mosetta/host-platform/site-archive';
import type { IDevSiteArchiveMetadata } from '@mosetta/host-platform/site-archive';
import { mediaBytesMatchType } from '@mosetta/media/signature';
import { restoreDevArchiveDatabase } from './devArchiveDatabase';
import { DevArchiveError } from './devArchiveError';
import { acquireDevProfileWriter, ensureDevProfileDirectory } from './devProfileWriter';

export const DEV_ARCHIVE_DIR = 'archive';
export const DEV_ARCHIVE_METADATA_FILE = 'site-archive.json';
export const DEV_ARCHIVE_MEDIA_DIR = 'archive-media';
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function writeArchiveFile(root: string, relative: string, data: Uint8Array | string): Promise<void> {
  const filename = path.resolve(root, relative);
  if (!filename.startsWith(root + path.sep)) throw new DevArchiveError('Invalid local archive path');
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  await fs.writeFile(filename, data, { mode: 0o600, flag: 'wx' });
}

export async function readInstalledDevArchive(stateDir: string | undefined): Promise<{
  directory: string;
  metadata: IDevSiteArchiveMetadata;
} | null> {
  if (!stateDir || stateDir === ':memory:') return null;
  const directory = path.join(stateDir, DEV_ARCHIVE_DIR);
  const info = await fs.lstat(directory).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isDirectory()) throw new DevArchiveError(`Not a local archive directory: ${directory}`);
  const file = path.join(directory, DEV_ARCHIVE_METADATA_FILE);
  if (!(await fs.lstat(file)).isFile()) throw new DevArchiveError('Missing local archive metadata');
  const metadata = JSON.parse(await fs.readFile(file, 'utf8')) as IDevSiteArchiveMetadata;
  if (metadata.version !== 1) throw new DevArchiveError('Unsupported local archive metadata');
  return { directory, metadata };
}

/** Installs a validated archive atomically beside the app's code. A second import cannot overwrite edited content. */
export async function importDevSiteArchive(root: string, filename: string): Promise<{
  directory: string;
  sourceSubdomain: string;
  contentFilesRestored: number;
  mediaFilesRestored: number;
  appDatabaseRestored: boolean;
}> {
  const appRoot = await fs.realpath(root);
  if (!(await fs.stat(path.join(appRoot, 'package.json'))).isFile()) throw new DevArchiveError('A local Mosetta checkout with package.json is required');
  const source = await fs.open(path.resolve(appRoot, filename), 'r');
  let bytes: Uint8Array;
  try {
    const info = await source.stat();
    if (!info.isFile() || !info.size || info.size > MAX_ARCHIVE_BYTES) throw new DevArchiveError('A site archive file of at most 100 MiB is required');
    bytes = new Uint8Array(await source.readFile());
    if (!bytes.length || bytes.length > MAX_ARCHIVE_BYTES) throw new DevArchiveError('A site archive file of at most 100 MiB is required');
  } finally {
    await source.close();
  }
  const plan = await planDevSiteArchive(bytes, mediaBytesMatchType);
  const writer = acquireDevProfileWriter(appRoot);
  try {
    const stateDir = path.join(writer.directory, 'state');
    ensureDevProfileDirectory(stateDir);
    const directory = path.join(stateDir, DEV_ARCHIVE_DIR);
    if (await readInstalledDevArchive(stateDir)) throw new DevArchiveError('This checkout already has an imported site');
    const staging = await fs.mkdtemp(path.join(stateDir, '.archive-'));
    try {
      let contentFilesRestored = 0;
      let mediaFilesRestored = plan.managedMedia.length;
      for (const [relative, data] of plan.files) {
        await writeArchiveFile(staging, relative, data);
        if (relative.startsWith('media/')) mediaFilesRestored++;
        else contentFilesRestored++;
      }
      for (const item of plan.managedMedia) {
        await writeArchiveFile(staging, `${DEV_ARCHIVE_MEDIA_DIR}/${item.resourceId}`, item.bytes);
      }
      if (plan.config) await writeArchiveFile(staging, 'config.json', plan.config);
      if (plan.appDatabase) {
        const database = path.join(staging, 'database');
        ensureDevProfileDirectory(database);
        restoreDevArchiveDatabase(path.join(database, 'dev.sqlite'), plan.appDatabase);
      }
      await writeArchiveFile(staging, DEV_ARCHIVE_METADATA_FILE, JSON.stringify(plan.metadata));
      await fs.rename(staging, directory);
      return { directory, sourceSubdomain: plan.manifest.subdomain, contentFilesRestored, mediaFilesRestored, appDatabaseRestored: Boolean(plan.appDatabase) };
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  } finally {
    writer.release();
  }
}
