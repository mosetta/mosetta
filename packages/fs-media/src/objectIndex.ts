import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FsMediaError, objectPath, readStream } from './objectFiles';
import type { IRange, ITarget, StagedFile } from './objectFiles';

export interface IMetadata extends ITarget {
  readonly size: number;
  readonly etag: string;
  readonly contentType: string;
  readonly cacheControl: string;
}

interface IEntry extends IMetadata {
  readonly staged: string | null;
}

function safeRoot(root: string): string {
  if (!root) throw new FsMediaError('Object storage root is required');
  mkdirSync(root, { mode: 0o700, recursive: true });
  if (!lstatSync(root).isDirectory()) throw new FsMediaError('Unsafe storage root');
  const db = join(root, '.objects.sqlite');
  const file = lstatSync(db, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new FsMediaError('Unsafe metadata database');
  return db;
}

/** One owner per root. The SQLite intent survives a kill between indexing a PUT and its rename. */
export class ObjectIndex {
  private readonly db: DatabaseSync;

  private sequence = 0;

  bytes = 0;

  constructor(readonly root: string, readonly maxBytes: number | null, origin: string) {
    this.db = new DatabaseSync(safeRoot(root));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS source (id INTEGER PRIMARY KEY, origin TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS objects (
        bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT NOT NULL,
        contentType TEXT NOT NULL, cacheControl TEXT NOT NULL, touched INTEGER NOT NULL,
        staged TEXT, PRIMARY KEY (bucket, key)
      );
      CREATE INDEX IF NOT EXISTS lru ON objects (touched);
    `);
    this.db.prepare('INSERT OR IGNORE INTO source VALUES (1, ?)').run(origin);
    if (this.db.prepare('SELECT origin FROM source WHERE id=1').get()?.origin !== origin) {
      this.close();
      throw new FsMediaError('Use a separate cache root for each S3 endpoint and local store');
    }
    const stats = this.db.prepare('SELECT sum(size) AS bytes, max(touched) AS seq FROM objects').get();
    this.bytes = Number(stats?.bytes ?? 0);
    this.sequence = Number(stats?.seq ?? 0);
    this.recover();
    this.evict();
  }

  private recover(): void {
    const pending = this.db.prepare('SELECT * FROM objects WHERE staged IS NOT NULL').all() as unknown as IEntry[];
    for (const row of pending) this.finish(row);
    for (const file of readdirSync(this.root)) {
      if (/^\.part-[a-f0-9-]{36}$/.test(file)) rmSync(join(this.root, file));
    }
  }

  private finish(row: IEntry): void {
    if (!row.staged || !/^\.part-[a-f0-9-]{36}$/.test(row.staged)) throw new FsMediaError('Invalid staging record');
    const pending = join(this.root, row.staged);
    const path = objectPath(this.root, row, true);
    if (existsSync(pending)) renameSync(pending, path);
    if (!existsSync(path)) throw new FsMediaError('Missing staged object');
    this.db.prepare('UPDATE objects SET staged=NULL WHERE bucket=? AND key=?').run(row.bucket, row.key);
  }

  private evict(): void {
    if (this.maxBytes === null) return;
    while (this.bytes > this.maxBytes) {
      const row = this.db.prepare('SELECT * FROM objects ORDER BY touched LIMIT 1').get() as unknown as IEntry;
      this.remove(row);
    }
  }

  private entry(object: ITarget): IEntry | undefined {
    return this.db.prepare('SELECT * FROM objects WHERE bucket=? AND key=?').get(object.bucket, object.key) as unknown as IEntry | undefined;
  }

  find(object: ITarget): IMetadata | undefined {
    const row = this.entry(object);
    if (!row) return;
    if (row.staged) this.finish(row);
    if (existsSync(objectPath(this.root, row))) return row;
    this.remove(row);
  }

  body(row: IMetadata, range?: IRange): ReadableStream<Uint8Array> {
    if (this.maxBytes !== null) {
      this.db.prepare('UPDATE objects SET touched=? WHERE bucket=? AND key=?').run(++this.sequence, row.bucket, row.key);
    }
    return readStream(objectPath(this.root, row), range);
  }

  save(metadata: IMetadata, file: StagedFile): void {
    const { bucket, key, size, etag, contentType, cacheControl } = metadata;
    const previous = this.entry(metadata);
    objectPath(this.root, metadata, true);
    this.db.prepare('INSERT OR REPLACE INTO objects VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(bucket, key, size, etag, contentType, cacheControl, ++this.sequence, file.name);
    file.indexed = true;
    this.bytes += size - (previous?.size ?? 0);
    this.finish({ ...metadata, staged: file.name });
    this.evict();
  }

  remove(object: ITarget): void {
    const row = this.entry(object);
    if (!row) return;
    rmSync(objectPath(this.root, row), { force: true });
    this.db.prepare('DELETE FROM objects WHERE bucket=? AND key=?').run(row.bucket, row.key);
    this.bytes -= row.size;
  }

  // The LRU sequence is unrelated to object age. Use the persisted file time even after restart.
  lastModified(row: IMetadata): Date {
    return lstatSync(objectPath(this.root, row)).mtime;
  }

  *list(bucket: string, prefix: string, after: string): Generator<IMetadata> {
    const rows = this.db.prepare('SELECT * FROM objects WHERE bucket=? AND key>=? AND key>? ORDER BY key')
      .iterate(bucket, prefix, after);
    for (const record of rows) {
      const row = record as unknown as IEntry;
      if (!row.key.startsWith(prefix)) break;
      yield row;
    }
  }

  close(): void {
    this.db.close();
  }
}
