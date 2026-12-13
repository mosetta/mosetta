import { useMemo, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import { useIsPreviewMode } from '@mosetta/react';
import type { IProject } from '../projects/cabinet';
import { SitePortabilityClient } from './portabilityClient';
import type { ISiteImportResultJson } from './portabilityClient';

/**
 * Cabinet settings tab for exporting and importing a portable `.tar.gz` site archive.
 * @ui-case cabinet.site.archive-round-trip [browser] — Download archives in the background and restore the site in Cabinet
 */
export function PortabilitySettings({ site }: { readonly site: IProject }): ReactElement {
  const preview = useIsPreviewMode();
  const client = useMemo(() => new SitePortabilityClient(site.subdomain), [site.subdomain]);
  const [downloadRequested, setDownloadRequested] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imported, setImported] = useState<ISiteImportResultJson | null>(null);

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
        Download a portable archive (.tar.gz) of this site or restore one into this site. Secrets, access keys, and team memberships are excluded.
      </p>
      <div className="cab-actions">
        {preview || importing ? (
          <button type="button"
                  className="cab-button"
                  disabled>Download site archive (.tar.gz)</button>
        ) : (
          <a className="cab-button"
             data-test-id="site-export-button"
             href={client.exportUrl}
             target="_blank"
             rel="noopener"
             onClick={() => setDownloadRequested(true)}>
            Download site archive (.tar.gz)
          </a>
        )}
        <label className="cab-button"
               data-test-id="site-import-label">
          {importing ? 'Importing archive…' : 'Import archive (.tar.gz)'}
          <input type="file"
                 accept=".tar.gz,.tgz,application/gzip"
                 style={{ display: 'none' }}
                 disabled={preview || importing}
                 onChange={(e) => void onFileSelected(e)} />
        </label>
      </div>
      {downloadRequested ? (
        <p className="cab-note"
           role="status">
          Your browser handles the download. If the archive cannot be prepared, the new tab shows the error.
        </p>
      ) : null}
      {imported ? (
        <p className="cab-note"
           data-test-id="site-import-result">
          {`Restored ${imported.contentFilesRestored} content file(s), ${imported.mediaFilesRestored} media file(s)${imported.appDatabaseRestored ? ', and app database' : ''} from "${imported.sourceSubdomain}".`}
        </p>
      ) : null}
      {error ? (
        <p className="cab-error"
           role="alert"
           data-test-id="site-portability-error">{error}</p>
      ) : null}
    </section>
  );
}
