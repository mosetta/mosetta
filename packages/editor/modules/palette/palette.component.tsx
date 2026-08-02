import { MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import { defineComponentModule } from '@distrojs/react';
import { useDi } from '@distrojs/react/di';
import { useServerAction } from '@distrojs/react/server-action';
import './palette.css';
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

    const canInsert = !!state.doc;
    const insert = async (full: string) => {
      if (!session.snapshot().doc) return;
      const loaded: { module?: unknown } | undefined = holder.loadModule
        ? await holder.loadModule(full)
        : holder.getModule(full);
      const mod = loaded?.module as IComponentModuleShape | undefined;
      const settings = mod?.defaultSettings ? mod.defaultSettings() : {};
      session.insertNode(full, settings);
    };

    return (
      <div className="palette">
        <div className="palette__title">Components</div>
        {!canInsert && <div className="palette__hint">Open a draft to insert nodes</div>}
        <ul className="palette__list">
          {result.components.map((c) => (
            <li key={c.id}
                className="palette__item"
                data-component={c.id}
                data-has-editor={c.hasEditor}>
              <span className="palette__name">{c.reference.namespace}/{c.reference.name}</span>
              <span className="palette__version">@{c.reference.version}</span>
              {c.hasEditor && <span className="palette__editor-badge"
                                    title="has settings form">✎</span>}
              <button type="button"
                      className="palette__insert"
                      data-action="insert"
                      disabled={!canInsert}
                      onClick={() => {
                        void insert(c.id); 
                      }}>
                + insert
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
