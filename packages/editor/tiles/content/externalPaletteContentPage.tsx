import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { paletteRequest } from './paletteConsentClient';
import type { IExternalTileHostsResponse, IPaletteReleaseOffers, TPaletteReply } from './paletteConsentClient';
import { choosePaletteContent, PaletteContentChoices, paletteContentChoiceOf } from './paletteContentChoices';
import { PaletteServerModel } from './paletteServerClient';

type TInstalledOffers = IPaletteReleaseOffers & Pick<IExternalTileHostsResponse, 'publish'>;

function AddInstalledContent({ endpoint, id, release }: {
  readonly endpoint: string;
  readonly id: string;
  readonly release: TInstalledOffers;
}): ReactElement {
  const canRunServer = release.allowServerActions === true;
  const [choices, setChoices] = useState(() => choosePaletteContent(release.pages?.entries ?? [], release.publish, canRunServer));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = paletteContentChoiceOf(choices);

  const add = async (): Promise<void> => {
    if (busy || !release.pages || !selected?.length) return;
    setBusy(true);
    setError(null);
    const reply = await paletteRequest<IExternalTileHostsResponse>(endpoint, 'POST', { body: {
      operation: 'addPages',
      id,
      pages: { digest: release.pages.digest, entries: selected },
    } });
    setBusy(false);
    if (reply.ok) setSaved(true);
    else setError(reply.message);
  };

  return (
    <div className="palette-consent"
         data-test-id="external-tile-host-content"
         data-frozen={busy || undefined}
         aria-busy={busy || undefined}>
      <section className="wb-panel">
        <h1 className="wb-page__heading">{`${release.palette}@${release.version}`}</h1>
        {saved ? <p className="wb-panel__lead"
                    role="status">The selected pages and prefabs are available in Workbench.</p> : null}
        {!saved && !choices.length ? <p className="wb-panel__lead">This release offers no pages or prefabs.</p> : null}
      </section>
      {!saved && choices.length ? (
        <PaletteContentChoices choices={choices}
                               busy={busy}
                               publish={release.publish}
                               server={canRunServer}
                               onChange={(index, patch) => setChoices((items) => items.map((item, i) => i === index ? { ...item, ...patch } : item))} />
      ) : null}
      {error ? <p className="wb-problem"
                  role="alert"
                  data-test-id="external-tile-host-error">{error}</p> : null}
      <div className="wb-form-footer">
        <a className="wb-button"
           href={PaletteServerModel.paletteHref(release.palette)}>Open palette</a>
        {!saved && choices.length ? (
          <button type="button"
                  className="wb-button wb-button--main wb-form-footer__primary"
                  data-test-id="external-tile-host-add-content"
                  disabled={busy || !selected?.length}
                  onClick={() => void add()}>{busy ? 'Adding…' : 'Add selected items'}</button>
        ) : null}
      </div>
    </div>
  );
}

export function ExternalPaletteContentPage({ id, palettesPath }: { readonly id: string; readonly palettesPath: string }): ReactElement {
  const endpoint = `${palettesPath}/external`;
  const [loaded, setLoaded] = useState<TPaletteReply<TInstalledOffers> | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    setLoaded(null);
    void paletteRequest<TInstalledOffers>(endpoint, 'POST', { body: { operation: 'inspectInstalled', id }, signal: request.signal }).then((reply) => {
      if (!request.signal.aborted) setLoaded(reply);
    });
    return () => request.abort();
  }, [id, endpoint, retry]);

  if (!loaded) return <p className="wb-note"
                         role="status">Reading pages and prefabs…</p>;
  if (!loaded.ok) {
    return (
      <div className="wb-actions">
        <p className="wb-problem"
           role="alert">{loaded.message}</p>
        <button type="button"
                className="wb-button"
                onClick={() => setRetry((count) => count + 1)}>Retry</button>
      </div>
    );
  }
  return <AddInstalledContent key={id}
                              endpoint={endpoint}
                              id={id}
                              release={loaded.value} />;
}
