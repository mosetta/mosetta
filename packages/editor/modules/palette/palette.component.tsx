import { MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import { defineComponentModule } from '@distrojs/react';
import { useDi } from '@distrojs/react/di';
import { useServerAction } from '@distrojs/react/server-action';
import './palette.css';
import { ICatalogEntry } from '@distrojs/content';
import { listComponentsToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';

// The component palette: the REAL provider catalog (public/modules.json via the `content` server
// module). Stage 5: clicking an item INSERTS a node into the edited draft — the
// component module is loaded through the holder to SEED settings from its defaultSettings()
// (copy-on-insert: the runtime never merges settings).
interface IComponentModuleShape {
  defaultSettings?: () => Record<string, unknown>;
}

export default defineComponentModule({
  Component: () => {
    const catalog = useServerAction({ token: listComponentsToken, input: {} });
    const holder = useDi(MODULES_HOLDER_TOKEN);
    const { session, state } = useEditingSession();

    if (catalog.isLoading()) return <div className="palette palette__loading">Loading catalog…</div>;
    if (catalog.isError()) {
      return <div className="palette palette__error">catalog failed: {catalog.serverError.code}</div>;
    }
    if (!catalog.isSuccess()) return null;

    const result = catalog.serverData;
    if (!result.ok) return <div className="palette palette__error">catalog failed: {result.code}</div>;

    const insert = async (full: string) => {
      if (!session.snapshot().doc) return;
      const loaded: { module?: unknown } | undefined = holder.loadModule
        ? await holder.loadModule(full)
        : holder.getModule(full);
      const mod = loaded?.module as IComponentModuleShape | undefined;
      const settings = mod?.defaultSettings ? mod.defaultSettings() : {};
      session.insertNode(full, settings);
    };

    // The place picked in the preview ("+" on a slot) is what an insert needs: without one there is
    // nowhere to put a block, so the rows offer nothing but themselves. Picking is the preview's
    // job, which keeps a single insertion path instead of two competing ones.
    const point = state.insertionPoint;
    // one branch per provider namespace at a version — the shape a page author thinks in
    const groups = new Map<string, ICatalogEntry[]>();
    for (const component of result.components) {
      const branch = `${component.reference.namespace}@${component.reference.version}`;
      groups.set(branch, [...(groups.get(branch) ?? []), component]);
    }

    // Always the same strip, whatever it says — a hint that appears and disappears would shift the
    // whole list under the pointer. The panel's own tab already says "Palette", so no title here.
    const hint = !state.doc
      ? 'Open a page draft to insert blocks'
      : point
        ? `Pick a block to insert into ${point.parentId}`
        : 'Press “+” in the preview to choose where a block goes';

    return (
      <div className="palette">
        {!state.inspecting && (
          <div className="palette__warning"
               data-palette-warning>
            <span aria-hidden="true">⚠</span>
            <span>The inspector is off — turn it back on in the preview to add anything</span>
          </div>
        )}
        <div className="palette__hint"
             data-palette-hint={state.doc ? (point ? 'pick-component' : 'pick-place') : 'no-draft'}>{hint}</div>
        {/* the frame that says "the answer is in here" — the same one the preview is wearing */}
        <div className={point ? 'palette__waiting palette--waiting' : undefined}
             data-palette-waiting={point ? `${point.parentId}:${point.slot}` : undefined}>
          <ul className="palette__tree">
            {[...groups].map(([branch, components]) => (
              <li key={branch}
                  className="palette__branch"
                  data-branch={branch}>
                <div className="palette__branch-title">{branch}</div>
                <ul className="palette__leaves">
                  {components.map((c) => (
                    <li key={c.id}
                        className="palette__item"
                        data-component={c.id}
                        data-has-editor={c.hasEditor}>
                      <span className="palette__name">{c.reference.name}</span>
                      {point && (
                        <button type="button"
                                className="palette__insert"
                                data-action="insert"
                                onClick={() => {
                                  void insert(c.id);
                                }}>
                          insert into {point.parentId}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
