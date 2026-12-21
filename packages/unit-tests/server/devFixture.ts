import { expect, onTestFinished } from 'vitest';
import { devContentPersistence } from '../../dev-runtime/src/devContentJournal';
import { createMemoryFetcher } from '../../dev-runtime/src/memoryFetcher';
import { openNodeSqlStorage } from '../../dev-runtime/src/nodeSqlStorage';
import type { ISqlStorage } from '../../dev-runtime/src/nodeSqlStorage';

export function openDevDatabase() {
  const db = openNodeSqlStorage(':memory:');
  onTestFinished(() => {
    try {
      expect(db.sql.exec('PRAGMA integrity_check').one().integrity_check).toBe('ok');
    } finally {
      db.close();
    }
  });
  return db;
}

export function contentJournal(db: ISqlStorage) {
  db.sql.exec('CREATE TABLE dev_content_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
  const journal = devContentPersistence(db.sql, () => false);
  let loseReply = false;
  return {
    read: journal.read,
    write(state: Parameters<typeof journal.write>[0]) {
      journal.write(state);
      if (loseReply && state.active === null && state.operations.at(-1)?.state === 'completed') {
        throw new Error('Lost local metadata reply');
      }
    },
    failFinal() {
      loseReply = true;
    },
  };
}

/** Observe real memory fetches and optionally lose the reply after a successful PUT. */
export class ObservedDisk {
  private readonly files = new Map<string, Uint8Array>();

  private readonly store = createMemoryFetcher(this.files, { writable: true });

  readonly reads: string[] = [];

  writes = 0;

  failAfterPut?: () => void;

  seed(key: string, value: string) {
    this.files.set(key, new TextEncoder().encode(value));
  }

  text(key: string) {
    const bytes = this.files.get(key);
    return bytes && new TextDecoder().decode(bytes);
  }

  async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const writing = request.method === 'PUT' || request.method === 'DELETE';
    if (!writing) this.reads.push(decodeURIComponent(new URL(request.url).pathname.slice(1)));
    const response = await this.store.fetch(request);
    if (writing && response.ok) {
      this.writes++;
      if (request.method === 'PUT') this.failAfterPut?.();
    }
    return response;
  }
}

export function catalogFiles(id: string) {
  const files = new ObservedDisk();
  files.seed('current/public/index.json', JSON.stringify({
    version: 1, palettes: { local: { latest: '1.0.0', versions: ['1.0.0'] } },
  }));
  files.seed('current/public/local@1.0.0/manifest.json', JSON.stringify({
    version: 1, pkg: 'local', release: '1.0.0',
    entities: [{ id, reference: { namespace: 'local', type: 'component', name: 'Page', version: '1.0.0' } }],
  }));
  return files;
}
