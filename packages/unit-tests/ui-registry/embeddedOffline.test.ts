import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectInfoStore } from '../../../node_modules/@mosetta/editor/tiles/workbench/projectInfo';

afterEach(() => {
  ProjectInfoStore.reset();
});

describe('ProjectInfoStore.setOffline', () => {
  it('prevents embedded sandboxes from issuing /__mosetta__/project network requests', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    ProjectInfoStore.setOffline();
    const info = await ProjectInfoStore.describe(fetchSpy);
    expect(info).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
