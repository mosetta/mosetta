import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditingSession, EditingSessionHub } from '../../content/src/editing';
import type { IPageDoc } from '../../content/src/model';
import type { IContentMutationTarget } from '../../content/src/mutations';
import { EditingAutosave } from '../../editor/tiles/content/editingAutosave';

type THandle = ConstructorParameters<typeof EditingAutosave>[1];
type TInput = Parameters<NonNullable<ReturnType<THandle['snapshot']>['start']>>[0];
const target = (incarnation: string): IContentMutationTarget => ({ resourceId: 'resource', incarnation, accessVersion: 1 });
const page = (): IPageDoc => ({ id: 'root', reference: '_ns_test_t_component_n_Page_v_1_0_0', pattern: '/', children: [] });

function writer() {
  const inputs: TInput[] = [];
  const listeners = new Set<() => void>();
  let phase: 'idle' | 'pending' | 'done' = 'idle';
  const handle = { subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, snapshot: () => ({
    start: (input: TInput) => {
      inputs.push(input);
      phase = 'pending';
      for (const listener of listeners) listener();
    },
    isLoading: () => phase === 'pending', isError: () => false, isSuccess: () => phase === 'done',
    serverData: { ok: true, warnings: [] },
  }) } as unknown as THandle;
  return { handle, inputs, succeed: () => {
    phase = 'done';
    for (const listener of listeners) listener();
  } };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('managed resource target through editing workflows', () => {
  it('does not autosave a local specimen or infer a target from its name', async () => {
    vi.useFakeTimers();
    const session = new EditingSession(); const out = writer();
    new EditingAutosave(session, out.handle);
    session.openPage('article', 'draft-local', page());
    session.setPageMeta({ title: 'Local edit' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(session.snapshot().dirty).toBe(true);
    expect(out.inputs).toEqual([]);
  });

  it('copies the loaded incarnation and keeps an in-flight save bound across canvas switches', async () => {
    vi.useFakeTimers();
    const hub = new EditingSessionHub(); const first = hub.sessionFor('first'); const second = hub.sessionFor('second');
    const loaded = { ...target('old') }; first.openPage('article', 'draft-first', page(), 'pages', loaded);
    second.openPage('other', 'draft-second', page(), 'pages', target('other'));
    loaded.incarnation = 'changed-outside-session';
    hub.focus('first'); const out = writer(); new EditingAutosave(hub.active, out.handle);
    first.setPageMeta({ title: 'First edit' });
    await vi.advanceTimersByTimeAsync(1000);
    hub.focus('second'); out.succeed();
    expect(out.inputs[0]).toMatchObject({ name: 'article', target: target('old'), draftId: 'draft-first', page: { seq: 2 } });
    expect(first.snapshot()).toMatchObject({ seq: 2, dirty: false, target: target('old') });
    expect(second.snapshot()).toMatchObject({ seq: 1, dirty: false, target: target('other') });
  });

  it('closing a moved or deleted resource prevents queued writes and a recreated name uses its new incarnation', async () => {
    vi.useFakeTimers();
    const session = new EditingSession(); const out = writer(); new EditingAutosave(session, out.handle);
    session.openPage('article', 'draft-old', page(), 'pages', target('old'));
    session.setPageMeta({ title: 'Pending old edit' });
    session.closePage();
    await vi.advanceTimersByTimeAsync(1000);
    expect(out.inputs).toEqual([]);
    session.openPage('article', 'draft-new', page(), 'pages', target('new'));
    session.setPageMeta({ title: 'New edit' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(out.inputs).toHaveLength(1);
    expect(out.inputs[0]).toMatchObject({ target: target('new'), draftId: 'draft-new' });
  });
});
