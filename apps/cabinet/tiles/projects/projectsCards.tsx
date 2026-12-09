import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Link, useIsPreviewMode } from '@mosetta/react';
import { useServerAction, useServerActionCall } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { CabinetHelpers, ICONS, SiteFace, STATUS_LABEL } from './cabinet';
import type { IAccount, IProject } from './cabinet';
import { CreationAttemptStore } from './creationAttempt';
import { createSiteToken, removeSiteToken } from './projectsCommon';

export function LoadingSites(): ReactElement {
  return (
    <div className="cab-grid"
         aria-busy="true"
         aria-label="Loading your sites">
      {[0, 1, 2].map((i) => <div key={i}
                                 className="cab-card cab-card--ghost" />)}
    </div>
  );
}

export function RemoveSiteDialog({ site, onClose }: { site: IProject; onClose: () => void }): ReactElement {
  const preview = useIsPreviewMode();
  const [typed, setTyped] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const named = typed.trim().toLowerCase() === site.subdomain;
  const remove = useServerAction({ token: removeSiteToken, start: EServerActionStart.START_MANUAL });
  const busy = remove.isLoading();
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  useEffect(() => {
    if (remove.isSuccess()) {
      const said = remove.serverData;
      if (said.ok) onClose();
      else setProblem(CabinetHelpers.problemMessage(said.code, said.message, 'The site was not removed'));
    } else if (remove.isError()) {
      setProblem(CabinetHelpers.problemMessage(remove.serverError.code, remove.serverError.message, 'The site was not removed'));
    }
  }, [remove, onClose]);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (preview || !named || busy) return;
    setProblem(null);
    remove.start?.({ id: site.id, confirm: typed.trim() });
  };
  return (
    <div className="cab-modal"
         role="presentation"
         onMouseDown={(event) => {
           if (event.target === event.currentTarget && !busy) onClose();
         }}>
      <form className="cab-modal__card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cab-remove-title"
            data-test-id="site-remove-dialog"
            onSubmit={submit}>
        <h2 id="cab-remove-title"
            className="cab-modal__title">{`Remove ${site.subdomain}?`}</h2>
        <p className="cab-modal__text">
          <span className="cab-mono">{site.host}</span>
          {' '}
          stops serving and frees a site slot. Its files and history are kept, and this address stays reserved.
          {' '}
          This cannot be undone.
        </p>
        <label className="cab-modal__label"
               htmlFor="cab-remove-name">
          Type
          {' '}
          <span className="cab-mono">{site.subdomain}</span>
          {' '}
          to confirm
        </label>
        <input id="cab-remove-name"
               className="cab-modal__input"
               data-test-id="site-remove-name"
               value={typed}
               disabled={busy}
               autoComplete="off"
               spellCheck={false}
               autoFocus
               onChange={(event) => setTyped(event.target.value)} />
        {problem ? <p className="cab-modal__problem"
                      role="alert">{problem}</p> : null}
        <div className="cab-modal__actions">
          <button type="button"
                  className="cab-button"
                  disabled={busy}
                  onClick={onClose}>Cancel</button>
          <button type="submit"
                  className="cab-button cab-button--danger"
                  data-test-id="site-remove-confirm"
                  disabled={!named || busy}>
            {busy ? 'Removing…' : 'Remove the site'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function SiteCard({ site }: { site: IProject }): ReactElement {
  const live = site.status === 'active';
  const published = site.publicOrigin ? site.publicOrigin.replace(/^https:\/\//, '') : null;
  const [removing, setRemoving] = useState(false);
  return (
    <article className="cab-card"
             data-project={site.host}>
      <div className="cab-card__head">
        <SiteFace site={site}
                  size={44} />
        <div className="cab-card__title">
          <div className="cab-card__name-row">
            <h2 className="cab-card__name">{site.subdomain}</h2>
            <span className="cab-chip">{site.roles.join(', ')}</span>
          </div>
          <span className="cab-card__host">{site.host}</span>
          {published ? (
            <span className="cab-card__published">
              Published at
              {' '}
              <span className="cab-mono">{published}</span>
            </span>
          ) : null}
        </div>
        <div className="cab-card__corner">
          <Link className="cab-icon-button"
                data-test-id="site-settings-link"
                title="Settings"
                aria-label={`Settings of ${site.subdomain}`}
                href={CabinetHelpers.settingsPath(site)}>{ICONS.settings}</Link>
          {site.removable ? (
            <button type="button"
                    className="cab-icon-button cab-icon-button--danger"
                    data-test-id="site-remove"
                    title="Remove the site"
                    aria-label={`Remove ${site.subdomain}`}
                    onClick={() => setRemoving(true)}>{ICONS.remove}</button>
          ) : null}
        </div>
      </div>
      {!live && <p className="cab-card__status">{STATUS_LABEL[site.status]}</p>}
      {live && (
        <div className="cab-card__actions">
          <a className="cab-button cab-button--primary"
             href={`https://${site.host}/workbench`}>
            {ICONS.editor}
            Open the editor
          </a>
          <a className="cab-button"
             href={`https://${site.host}/`}>
            {ICONS.site}
            Open the site
          </a>
        </div>
      )}
      {removing ? <RemoveSiteDialog site={site}
                                    onClose={() => setRemoving(false)} /> : null}
    </article>
  );
}

export function NewSiteCard({ account }: { account: IAccount }): ReactElement | null {
  const preview = useIsPreviewMode();
  const [subdomain, setSubdomain] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const left = account.limit - account.owned;
  const create = useServerActionCall(createSiteToken);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const submit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (preview || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const attempt = await CreationAttemptStore.open(account.id, 'create', { subdomain });
      const said = await create({ requestId: attempt.requestId, subdomain });
      if (said.ok) {
        attempt.complete();
        setSubdomain('');
      } else {
        setProblem(CabinetHelpers.problemMessage(said.code, said.message, 'The site could not be created'));
      }
    } catch {
      // safe: keep the stored creation attempt intact so retrying with the same address checks the in-flight request
      setProblem('The creation result is unknown. Retry with the same address to check this attempt.');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }, [preview, account.id, subdomain, create]);

  if (left <= 0) return null;
  return (
    <form className="cab-card cab-new"
          data-test-id="cab-new-site"
          onSubmit={(e) => void submit(e)}
          aria-busy={busy}>
      <div className="cab-new__top">
        <label className="cab-new__label"
               htmlFor="cab-new-subdomain">New site</label>
        {problem
          ? <p className="cab-new__problem"
               role="alert">{problem}</p>
          : <p className="cab-new__hint">Letters, digits and hyphens. The site starts with a home page and its editor.</p>}
      </div>
      <div className="cab-new__row">
        <div className="cab-new__address">
          <input id="cab-new-subdomain"
                 className="cab-new__input"
                 value={subdomain}
                 disabled={busy}
                 placeholder="my-site"
                 autoComplete="off"
                 spellCheck={false}
                 onChange={(e) => setSubdomain(e.target.value.toLowerCase())} />
          <span className="cab-new__domain">.{account.projectsDomain}</span>
        </div>
        <button className="cab-button cab-button--primary"
                type="submit"
                disabled={busy || !subdomain.trim()}>{busy ? 'Creating…' : 'Create the site'}</button>
      </div>
    </form>
  );
}
