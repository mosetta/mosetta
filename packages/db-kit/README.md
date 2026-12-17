# `@mosetta/db-kit`

Portable data-layer helpers built on Mosetta's `IDatabase` and `CallerFetchError` contracts with zero third-party runtime dependencies.

## Features

- **`DocumentCollection<T>`**: project-scoped JSON document store `(project_id, id, revision, data_json)` with built-in SQLite migration, optional extra indexed columns and custom codec, `O(1)` batch lookup via `IN (SELECT value FROM json_each(?))`, optimistic locking (`revision + 1`, `409` on conflict), cursor pagination, and conditional delete.
- **`paginateCursor()`**: `limit + 1` cursor pagination with opaque UTF-8 base64url cursors, zero `OFFSET`, and safe limit clamping.
- **`ActionErrors` & `withStoreErrors()`**: typed `400`/`403`/`404`/`409`/`412`/`503` constructors over `CallerFetchError` and a store boundary wrapper that preserves intentional `CallerFetchError` throws while mapping unexpected storage failures to `503`.

## Quick Start

```ts
import { ActionErrors, DocumentCollection, paginateCursor, withStoreErrors } from '@mosetta/db-kit';
import type { IDatabase } from '@mosetta/server-action/server';

interface INote {
  id: string;
  revision: number;
  title: string;
}

export class NotesStore {
  private readonly notes: DocumentCollection<INote>;

  constructor(db: IDatabase) {
    this.notes = new DocumentCollection<INote>(db, { table: 'app_notes' });
  }

  save(projectId: string, note: INote): Promise<INote> {
    return this.notes.save(projectId, note);
  }

  async getOrThrow(projectId: string, id: string): Promise<INote> {
    const found = await this.notes.get(projectId, id);
    if (!found) throw ActionErrors.notFound('NOTE_NOT_FOUND', 'Note not found.');
    return found;
  }
}
```
