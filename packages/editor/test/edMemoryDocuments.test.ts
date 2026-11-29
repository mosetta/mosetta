import { describe, expect, it } from 'vitest';
import { MemoryConversations, MemoryNotes, MemoryResources, MemoryTasks, NOTES_KEY, TASK_KEY } from '../tiles/memory/memoryLogic';
import type { IMemoryDocuments } from '../tiles/memory/memoryLogic';

function memoryDocs(): { docs: IMemoryDocuments; files: Map<string, unknown> } {
  const files = new Map<string, unknown>();
  return {
    files,
    docs: {
      read: (path) => (files.has(path) ? Promise.resolve(files.get(path)) : Promise.reject(new Error('not found'))),
      write: (path, json) => {
        files.set(path, structuredClone(json));
        return Promise.resolve();
      },
      delete: (path) => {
        files.delete(path);
        return Promise.resolve();
      },
    },
  };
}

describe('edMemory document and resource classes', () => {
  const person = { id: 'u_alice', via: 'github', login: 'alice' };

  it('MemoryNotes reads, writes with revision check, and edits substrings cleanly', async () => {
    const { docs } = memoryDocs();
    expect(await MemoryNotes.read(docs)).toEqual({ text: '', rev: 0, at: null, by: null });

    const written = await MemoryNotes.write({
      documents: docs,
      text: 'Brand voice: calm  \r\nAudience: devs',
      by: 'alice',
      rev: 0,
      now: new Date('2026-01-01T00:00:00Z'),
    });
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    expect(written.notes.text).toBe('Brand voice: calm\nAudience: devs');
    expect(written.notes.rev).toBe(1);

    const conflict = await MemoryNotes.write({ documents: docs, text: 'stale', by: 'alice', rev: 0 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('CONFLICT');

    const edited = MemoryNotes.edit(written.notes, {
      edits: [{ old: 'calm', new: 'direct' }],
      append: 'Tone: concise',
    });
    expect(edited).toEqual({ text: 'Brand voice: direct\nAudience: devs\nTone: concise' });
    expect(MemoryNotes.edit(written.notes, { text: 'whole', append: 'extra' })).toEqual({
      refused: 'text replaces the whole notes: give it alone',
    });
  });

  it('MemoryTasks hands a waiting task over once and only to its owner', async () => {
    const { docs, files } = memoryDocs();
    files.set(TASK_KEY, { by: 'u_alice', task: 'Migrate blog', from: 'https://old.example' });
    expect(await MemoryTasks.take(docs, { id: 'u_bob', via: 'github', login: 'bob' })).toBeNull();
    expect(files.has(TASK_KEY)).toBe(true);
    expect(await MemoryTasks.take(docs, person)).toEqual({ task: 'Migrate blog', from: 'https://old.example' });
    expect(files.has(TASK_KEY)).toBe(false);
    expect(await MemoryTasks.take(docs, person)).toBeNull();
  });

  it('MemoryConversations keeps, lists, reads, and removes conversations per person', async () => {
    const { docs } = memoryDocs();
    const kept = await MemoryConversations.keep({
      documents: docs,
      person,
      id: 'conv-12345678',
      title: '  First   chat  ',
      state: { items: [{ kind: 'user', text: 'hi' }], history: [] },
      now: new Date('2026-01-02T00:00:00Z'),
    });
    expect(kept.ok).toBe(true);
    expect(await MemoryConversations.list(docs, person)).toEqual([
      { id: 'conv-12345678', title: 'First chat', updatedAt: '2026-01-02T00:00:00.000Z' },
    ]);
    const loaded = await MemoryConversations.read(docs, person, 'conv-12345678');
    expect(loaded?.title).toBe('First chat');
    expect(await MemoryConversations.remove(docs, person, 'conv-12345678')).toEqual([]);
    expect(await MemoryConversations.read(docs, person, 'conv-12345678')).toBeNull();
  });

  it('MemoryResources normalizes web addresses, decodes rows, and validates seeds', () => {
    expect(MemoryResources.webAddressOf('example.com/blog#top')).toBe('https://example.com/blog');
    expect(MemoryResources.webAddressOf('javascript:alert(1)')).toBeNull();
    expect(MemoryResources.idOf({ kind: 'github', fullName: 'Org/Repo', installationId: 7 })).toBe('github:org/repo');
    expect(MemoryResources.parseSeed({
      link: { kind: 'web', url: 'https://example.com/' },
      title: 'Example',
      addedBy: person,
      addedAt: '2026-01-01T00:00:00Z',
    })).not.toBeNull();
    expect(MemoryResources.parseSeed({
      link: { kind: 'web', url: 'https://example.com/' },
      title: 'Example',
      addedBy: person,
      addedAt: '2026-01-01T00:00:00Z',
      extra: true,
    })).toBeNull();
    expect(NOTES_KEY).toBe('notes.json');
  });
});
