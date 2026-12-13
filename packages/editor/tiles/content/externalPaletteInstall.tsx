import { useState } from 'react';
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { useHostCapability } from '../workbench/projectInfo';
import { paletteRequest } from './paletteConsentClient';
import type { IExternalCatalog, IExternalCatalogPalette, IExternalTileHostsResponse, IPaletteReleaseOffers } from './paletteConsentClient';
import { ReviewRelease } from './externalPaletteReview';
import { ExternalPaletteContentPage } from './externalPaletteContentPage';
import { PaletteServerModel } from './paletteServerClient';
import './paletteConsent.css';

function catalogAddress(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    // safe: invalid URLs leave the form disabled until corrected
    return null;
  }
}

function CatalogSearch({ initialUrl, busy, onInspect }: {
  readonly initialUrl: string;
  readonly busy: boolean;
  readonly onInspect: (url: string) => void;
}): ReactElement {
  const [url, setUrl] = useState(initialUrl);
  const valid = catalogAddress(url);
  return (
    <section className="wb-panel">
      <h1 className="wb-page__heading">Connect an external catalog</h1>
      <p className="wb-panel__lead">Enter the public HTTPS address of a tile catalog to choose a palette and review its release.</p>
      <form className="palette-consent__form"
            data-test-id="external-tile-host-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && valid) onInspect(valid);
            }}>
        <label className="palette-consent__field">
          <span>Catalog URL</span>
          <input type="url"
                 className="wb-input"
                 data-test-id="external-tile-host-url"
                 placeholder="https://cdn.example.com/my-catalog/"
                 autoComplete="off"
                 value={url}
                 disabled={busy}
                 onChange={(event) => setUrl(event.target.value)} />
        </label>
        <div className="wb-form-footer">
          <button type="submit"
                  className="wb-button wb-button--main wb-form-footer__primary"
                  data-test-id="external-tile-host-inspect"
                  disabled={busy || !valid}>{busy ? 'Reading…' : 'Find palettes'}</button>
        </div>
      </form>
    </section>
  );
}

function CatalogReleasePicker({ palette, busy, onInspect }: {
  readonly palette: IExternalCatalogPalette;
  readonly busy: boolean;
  readonly onInspect: (palette: string, version: string) => void;
}): ReactElement {
  const [version, setVersion] = useState(palette.latest);
  return (
    <li className="wb-card"
        data-test-id="external-tile-host-palette"
        data-palette={palette.palette}>
      <div className="wb-card__top"><strong className="wb-card__title">{palette.title}</strong></div>
      <p className="palette-consent__hint">{palette.palette}</p>
      <Select ariaLabel={`Version of ${palette.title}`}
              testId="external-tile-host-version"
              value={version}
              disabled={busy}
              options={palette.versions.map((value) => ({ value, label: value }))}
              onChange={setVersion} />
      <button type="button"
              className="wb-button"
              data-test-id="external-tile-host-release-review"
              disabled={busy || !version}
              onClick={() => onInspect(palette.palette, version)}>Review release</button>
    </li>
  );
}

function ExternalCatalogPicker({ palettesPath }: { readonly palettesPath: string }): ReactElement {
  const upgradeId = PaletteServerModel.readQuery('upgrade');
  const upgradePalette = PaletteServerModel.readQuery('palette');
  const previous = PaletteServerModel.readQuery('version');
  const initialUrl = PaletteServerModel.readQuery('url') ?? '';
  const [catalog, setCatalog] = useState<IExternalCatalog | null>(null);
  const [release, setRelease] = useState<IPaletteReleaseOffers | null>(null);
  const [access, setAccess] = useState({ owner: false, publish: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const request = async <T,>(input: unknown, accept: (data: T) => void): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const reply = await paletteRequest<T>(`${palettesPath}/external`, 'POST', { body: input });
    setBusy(false);
    if (reply.ok) accept(reply.value);
    else setError(reply.message);
  };

  const matched = catalog?.palettes.flatMap((candidate) => {
    if (!upgradeId) return [candidate];
    if (candidate.palette !== upgradePalette) return [];
    const versions = candidate.versions.filter((version) => version !== previous);
    const latest = candidate.latest === previous ? versions[0] : candidate.latest;
    return latest ? [{ ...candidate, versions, latest }] : [];
  });
  if (release) return <ReviewRelease palettesPath={palettesPath}
                                     release={release}
                                     owner={access.owner}
                                     publish={access.publish}
                                     upgradeId={upgradeId}
                                     onBack={() => setRelease(null)} />;
  return (
    <div className="palette-consent"
         aria-busy={busy || undefined}
         data-test-id="external-tile-host-install-page">
      {catalog ? (
        <>
          <section className="wb-panel">
            <h1 className="wb-page__heading">Choose a palette</h1>
            <p className="wb-panel__lead palette-consent__url">{catalog.url}</p>
            <div className="wb-actions">
              <button type="button"
                      className="wb-button"
                      disabled={busy}
                      onClick={() => setCatalog(null)}>Use another URL</button>
            </div>
          </section>
          <ul className="wb-cards palette-consent__releases">
            {matched?.map((palette) => (
              <CatalogReleasePicker key={palette.palette}
                                    palette={palette}
                                    busy={busy}
                                    onInspect={(name, version) => void request<IPaletteReleaseOffers>(
                                      { operation: 'inspect', url: catalog.url, palette: name, version },
                                      setRelease,
                                    )} />
            ))}
          </ul>
          {matched?.length === 0 ? <p className="wb-note">The catalog has no other available releases.</p> : null}
        </>
      ) : (
        <CatalogSearch initialUrl={initialUrl}
                       busy={busy}
                       onInspect={(url) => void request<IExternalCatalog & Pick<IExternalTileHostsResponse, 'owner' | 'publish'>>({ operation: 'catalog', url }, (result) => {
                         setCatalog(result);
                         setAccess({ owner: result.owner, publish: result.publish });
                       })} />
      )}
      {error ? <p className="wb-problem"
                  role="alert"
                  data-test-id="external-tile-host-error">{error}</p> : null}
      {busy ? <p className="wb-note"
                 role="status">Reading catalog release…</p> : null}
      <Link className="wb-back"
            href={PaletteServerModel.paletteHref()}>Cancel</Link>
    </div>
  );
}

export function ExternalPaletteInstallPage(): ReactElement {
  const palettesPath = useHostCapability('palettes');
  const pagesFor = PaletteServerModel.readQuery('pagesFor');
  if (!palettesPath) return <p className="wb-note"
                               role="status">Reading the site’s palette settings…</p>;
  if (pagesFor) return <ExternalPaletteContentPage id={pagesFor}
                                                   palettesPath={palettesPath} />;
  return <ExternalCatalogPicker palettesPath={palettesPath} />;
}
