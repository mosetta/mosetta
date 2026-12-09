import { useMemo, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import { useIsPreviewMode } from '@mosetta/react';
import type { IProject } from '../projects/cabinet';
import { SitePortabilityClient } from './portabilityClient';
import type { ISiteImportResultJson } from './portabilityClient';

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** Cabinet settings tab for exporting and importing a portable `.tar.gz` site archive. */
export function PortabilitySettings({ site }: { readonly site: IProject }): ReactElement {
  const preview = useIsPreviewMode();
  const client = useMemo(() => new SitePortabilityClient(site.subdomain), [site.subdomain]);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imported, setImported] = useState<ISiteImportResultJson | null>(null);

  const onExport = async (): Promise<void> => {
    if (preview) return;
    setExporting(true);
    setError(null);
    const result = await client.exportArchive();
    setExporting(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    triggerDownload(result.blob, result.filename);
  };

  const onFileSelected = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    if (preview) return;
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImporting(true);
    setError(null);
    setImported(null);
    const result = await client.importArchive(file);
    setImporting(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setImported(result.summary);
  };

  return (
    <section className="cab-section"
             data-test-id="site-portability">
      <h2 className="cab-section__title">Export &amp; Import</h2>
      <p className="cab-section__lead">
        Download a self-contained open-protocol archive (.tar.gz) of this site&apos;s pages, media, and app database — with zero host secrets — or restore an archive into this site.
      </p>
      <div className="cab-actions">
        <button type="button"
                className="cab-button"
                data-test-id="site-export-button"
                disabled={exporting || importing}
                onClick={() => void onExport()}>
          {exporting ? 'Preparing archive…' : 'Download site archive (.tar.gz)'}
        </button>
        <label className="cab-button"
               data-test-id="site-import-label">
          {importing ? 'Importing archive…' : 'Import archive (.tar.gz)'}
          <input type="file"
                 accept=".tar.gz,.tgz,application/gzip"
                 style={{ display: 'none' }}
                 disabled={exporting || importing}
                 onChange={(e) => void onFileSelected(e)} />
        </label>
      </div>
      {imported ? (
        <p className="cab-note"
           data-test-id="site-import-result">
          {`Restored ${imported.contentFilesRestored} content file(s), ${imported.mediaFilesRestored} media file(s)${imported.appDatabaseRestored ? ', and app database' : ''} from "${imported.sourceSubdomain}".`}
        </p>
      ) : null}
      {error ? (
        <p className="cab-error"
           data-test-id="site-portability-error">{error}</p>
      ) : null}
    </section>
  );
}
