/**
 * @ui-surface workbench.domains — Site address and custom domain management
 * @ui-case workbench.domains.manage-and-read [browser] — Users with the management permission add, check DNS, and disconnect domains, while project members can view them
 * @ui-case workbench.domains.theme-and-layout [browser] — Domains fits the Workbench in both themes at 1440 and 900 pixels
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { useServerActionCall } from '@mosetta/react/server-action';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { useHostDescription } from '../workbench/projectInfo';
import { AddDomainForm, DomainRow } from './domainRows';
import { addProjectDomainToken, listProjectDomainsToken, removeProjectDomainToken, verifyProjectDomainToken } from './domainsCommon';
import type { IDomainsSnapshot } from './domainsCommon';
import '../content/workbenchPage.css';
import '../workbenchHome/workbenchAccess.css';
import './domainsView.css';

function vercelRewrites(origin: string): string {
  return JSON.stringify({
    trailingSlash: false,
    rewrites: [
      { source: '/blog', destination: `${origin}/blog` },
      { source: '/blog/:path*', destination: `${origin}/blog/:path*` },
      { source: '/:lang([a-z]{2})/blog', destination: `${origin}/:lang/blog` },
      { source: '/:lang([a-z]{2})/blog/:path*', destination: `${origin}/:lang/blog/:path*` },
      { source: '/blog-sitemap.xml', destination: `${origin}/sitemap.xml` },
    ],
  }, null, 2);
}

function VercelRewrites({ origin }: { readonly origin: string }): ReactElement {
  return (
    <details className="wb-panel wb-domains__records">
      <summary>Serve blog paths through Vercel</summary>
      <p className="wb-note">Add these rewrites to the Vercel project that serves your domain.</p>
      <textarea className="wb-input wb-domains__rewrites"
                aria-label="Vercel rewrite configuration"
                readOnly
                rows={12}
                spellCheck={false}
                value={vercelRewrites(origin)} />
    </details>
  );
}

type TDomainsState
  = | { readonly state: 'loading' }
    | { readonly state: 'failed'; readonly message: string }
    | { readonly state: 'ready'; readonly data: IDomainsSnapshot };

function useDomainsList() {
  const list = useServerActionCall(listProjectDomainsToken);
  const [load, setLoad] = useState<TDomainsState>({ state: 'loading' });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoad({ state: 'loading' });
    void list({}).then(
      (data) => {
        if (alive) setLoad({ state: 'ready', data });
      },
      (error: unknown) => {
        if (alive) setLoad({ state: 'failed', message: Errors.toError(error).message });
      },
    );
    return () => {
      alive = false;
    };
  }, [list, revision]);
  return { load, setLoad, retry: () => setRevision((value) => value + 1) };
}

function CustomDomains(): ReactElement {
  const { load, setLoad, retry } = useDomainsList();
  const add = useServerActionCall(addProjectDomainToken);
  const verify = useServerActionCall(verifyProjectDomainToken);
  const remove = useServerActionCall(removeProjectDomainToken);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ id: string; message: string } | null>(null);
  const updating = useRef(false);

  async function update<T extends IDomainsSnapshot>(call: () => Promise<T>): Promise<T | null> {
    if (updating.current) return null;
    updating.current = true;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try {
      const data = await call();
      setLoad({ state: 'ready', data });
      return data;
    } catch (error) {
      setProblem(Errors.toError(error).message);
      return null;
    } finally {
      updating.current = false;
      setBusy(false);
    }
  }

  async function verifyDomain(id: string): Promise<void> {
    const result = await update(() => verify({ id }));
    if (result && !result.verified) setNotice({ id, message: result.reason ?? 'The DNS ownership record is still pending.' });
  }

  return (
    <section className="wb-panel"
             aria-busy={busy || load.state === 'loading'}
             aria-labelledby="wb-custom-domains-title">
      <h2 className="wb-panel__title"
          id="wb-custom-domains-title">Custom domains</h2>
      {load.state === 'loading' ? <WorkbenchSkeleton variant="table"
                                                     label="Loading custom domains" /> : null}
      {load.state === 'failed' ? (
        <div className="wb-problem wb-actions"
             role="alert">
          <span>{load.message}</span>
          <button type="button"
                  className="wb-button"
                  onClick={retry}>Retry</button>
        </div>
      ) : null}
      {load.state === 'ready' ? (
        <>
          {load.data.canManage ? <AddDomainForm busy={busy}
                                                onAdd={async (domain) => Boolean(await update(() => add({ domain })))} />
            : <p className="wb-note">You need the Manage custom domains permission to change these settings.</p>}
          {problem ? <p className="wb-problem"
                        role="alert">{problem}</p> : null}
          {load.data.domains.length ? (
            <ul className="wb-domains__list">
              {load.data.domains.map((item) => (
                <DomainRow key={item.id}
                           item={item}
                           cnameTarget={load.data.cnameTarget}
                           canManage={load.data.canManage}
                           busy={busy}
                           notice={notice?.id === item.id ? notice.message : undefined}
                           onVerify={() => void verifyDomain(item.id)}
                           onRemove={async () => Boolean(await update(() => remove({ id: item.id })))} />
              ))}
            </ul>
          ) : <p className="wb-note">No custom domains connected yet.</p>}
        </>
      ) : null}
    </section>
  );
}

export function DomainsView(): ReactElement {
  const { info, known } = useHostDescription();
  const origin = info?.domainsOrigin ?? info?.publicOrigin ?? (typeof window === 'undefined' ? null : window.location.origin);
  return (
    <section className="wb-page wb-page--narrow wb-access wb-domains"
             data-test-id="workbench-domains">
      <header className="wb-page__header">
        <h1 className="wb-page__heading">Domains</h1>
      </header>
      <div className="wb-domains__body">
        <section className="wb-panel">
          <h2 className="wb-panel__title">Site address</h2>
          {origin ? <a className="wb-domains__link"
                       data-test-id="workbench-site-address"
                       href={origin}
                       target="_blank"
                       rel="noreferrer">{origin}</a> : <p className="wb-note">Loading site address…</p>}
        </section>
        {!known ? <WorkbenchSkeleton variant="table"
                                     label="Loading custom domains" /> : info?.domainsOrigin
          ? <CustomDomains />
          : <p className="wb-note">This host does not manage custom domains.</p>}
        {info?.domainsOrigin ? <VercelRewrites origin={info.domainsOrigin} /> : null}
      </div>
    </section>
  );
}
