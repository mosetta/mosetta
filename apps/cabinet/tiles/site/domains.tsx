import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { useIsPreviewMode } from '@mosetta/react';
import { Input } from '@mosetta/ui';
import '@mosetta/ui/input.css';
import type { IProject } from '../projects/cabinet';
import { SiteDomainsClient } from './domainsClient';
import type { IProjectDomainItem, IProjectDomainsSnapshot, TDomainsLoadState } from './domainsClient';

const DNS_BOX_STYLE = {
  width: '100%', marginTop: '4px', padding: '10px 12px', border: '1px solid var(--cab-line)', borderRadius: '10px',
  background: 'var(--nc-surface-2)', fontSize: '13px', display: 'flex', flexDirection: 'column' as const, gap: '6px',
};

function DnsInstructions({ item, cnameTarget }: { item: IProjectDomainItem; cnameTarget: string }): ReactElement {
  return (
    <div style={DNS_BOX_STYLE}
         data-test-id="site-domain-dns">
      <div><strong>1. Ownership verification:</strong> <code className="cab-mono">TXT</code> <code className="cab-mono">{`_mosetta.${item.domain}`}</code>{'\u00A0→ '}<code className="cab-mono">{item.verificationToken}</code></div>
      <div><strong>2. Routing:</strong> <code className="cab-mono">CNAME</code> <code className="cab-mono">{item.domain}</code>{'\u00A0→ '}<code className="cab-mono">{cnameTarget}</code> <span className="cab-secrets__hint">(or ALIAS / ANAME / A record for apex domains)</span></div>
    </div>
  );
}

interface IDomainRowProps {
  readonly item: IProjectDomainItem; readonly cnameTarget: string; readonly owner: boolean; readonly busy: boolean;
  readonly notice: string | null; readonly onVerify: (id: string) => void; readonly onRemove: (id: string) => void;
}

function DomainRow({ item, cnameTarget, owner, busy, notice, onVerify, onRemove }: IDomainRowProps): ReactElement {
  const verified = item.status === 'verified';
  const badgeStyle = verified ? { background: 'var(--nc-success-soft)', color: 'var(--nc-success)' } : { background: 'var(--cab-pending-soft)', color: 'var(--cab-pending)' };
  return (
    <li className="cab-secrets__item"
        data-test-id="site-custom-domain"
        data-domain={item.domain}
        data-status={item.status}>
      <span className="cab-secrets__name">{item.domain}</span>
      <span className="cab-chip"
            style={badgeStyle}
            data-test-id="site-domain-status">{verified ? 'Verified' : 'Pending DNS'}</span>
      <span style={{ flex: '1 1 auto' }} />
      {owner && !verified ? (
        <button type="button"
                className="cab-button cab-secrets__remove"
                data-test-id="site-domain-verify"
                disabled={busy}
                onClick={() => onVerify(item.id)}>Verify DNS</button>
      ) : null}
      {owner ? (
        <button type="button"
                className="cab-button cab-secrets__remove"
                data-test-id="site-domain-remove"
                disabled={busy}
                onClick={() => onRemove(item.id)}>Remove</button>
      ) : null}
      {notice ? (
        <p className="cab-secrets__problem"
           style={{ flexBasis: '100%' }}
           data-test-id="site-domain-notice"
           role="status">{notice}</p>
      ) : null}
      {!verified ? (
        <DnsInstructions item={item}
                         cnameTarget={cnameTarget} />
      ) : (
        <details style={{ flexBasis: '100%' }}>
          <summary className="cab-secrets__hint"
                   style={{ cursor: 'pointer' }}>DNS records</summary>
          <DnsInstructions item={item}
                           cnameTarget={cnameTarget} />
        </details>
      )}
    </li>
  );
}

function AddDomainForm({ busy, onAdd }: { busy: boolean; onAdd: (domain: string) => Promise<boolean> }): ReactElement {
  const [domain, setDomain] = useState('');
  const trimmed = domain.trim();
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!trimmed || busy) return;
    if (await onAdd(trimmed)) setDomain('');
  };
  return (
    <form className="cab-secrets__form"
          data-test-id="site-domain-form"
          onSubmit={(e) => void submit(e)}>
      <div className="cab-domain__row">
        <label className="cab-domain__field">
          <span>Custom domain</span>
          <Input className="cab-input dui-root"
                 data-test-id="site-domain-input"
                 value={domain}
                 disabled={busy}
                 placeholder="shop.yourdomain.com"
                 autoComplete="off"
                 spellCheck={false}
                 onChange={(e) => setDomain(e.target.value)} />
        </label>
        <button className="cab-button cab-button--primary"
                type="submit"
                data-test-id="site-domain-add"
                disabled={busy || !trimmed}>{busy ? 'Working…' : 'Add domain'}</button>
      </div>
    </form>
  );
}

function previewDomainsSnapshot(site: IProject): IProjectDomainsSnapshot {
  return {
    cnameTarget: site.host,
    owner: true,
    domains: [
      {
        id: 'preview-domain-1',
        domain: `${site.subdomain}.example.com`,
        status: 'verified',
        verificationToken: 'mosetta-verify-preview',
        verifiedAt: '2026-01-15T12:00:00Z',
        createdAt: '2026-01-15T11:55:00Z',
      },
    ],
  };
}

/** Cabinet settings section for attaching, verifying, and removing custom hostnames on a site. */
export function CustomDomainsSettings({ site }: { readonly site: IProject }): ReactElement {
  const preview = useIsPreviewMode();
  const client = useMemo(() => new SiteDomainsClient(site.subdomain), [site.subdomain]);
  const [load, setLoad] = useState<TDomainsLoadState>(() => (
    preview ? { state: 'ready', data: previewDomainsSnapshot(site) } : { state: 'loading' }
  ));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notices, setNotices] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    if (preview) return undefined;
    let live = true;
    client.list().then(
      (data) => live && setLoad({ state: 'ready', data }),
      (caught: unknown) => live && setLoad({ state: 'failed', message: Errors.toError(caught).message }),
    );
    return () => {
      live = false;
    };
  }, [client, preview]);

  const runUpdate = useCallback(async (action: () => Promise<IProjectDomainsSnapshot>): Promise<boolean> => {
    if (preview) return false;
    setBusy(true);
    setProblem(null);
    try {
      setLoad({ state: 'ready', data: await action() });
      return true;
    } catch (caught) {
      // fallback: display API or network failure inline to the site owner
      setProblem(Errors.toError(caught).message);
      return false;
    } finally {
      setBusy(false);
    }
  }, [preview]);

  const verifyDomain = useCallback(async (id: string): Promise<void> => {
    if (preview) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await client.verify(id);
      setLoad({ state: 'ready', data: result });
      setNotices((prev) => (result.verified
        ? Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id))
        : { ...prev, [id]: result.reason ?? 'DNS records not detected yet. Try again after propagation.' }));
    } catch (caught) {
      // fallback: surface verification failure inline
      setProblem(Errors.toError(caught).message);
    } finally {
      setBusy(false);
    }
  }, [client, preview]);

  const ready = load.state === 'ready' ? load.data : null;
  return (
    <section className="cab-settings__section cab-secrets"
             data-test-id="site-custom-domains"
             aria-busy={busy || load.state === 'loading'}>
      <h2 className="cab-settings__title">{ready ? `Custom domains\u00A0· ${ready.domains.length}` : 'Custom domains'}</h2>
      <p className="cab-settings__text">Connect your own hostname directly to this site. Add the two DNS records at your provider, then run Verify DNS.</p>
      {load.state === 'failed' ? <p className="cab-secrets__problem"
                                    role="alert">{`Custom domains could not be loaded — ${load.message}`}</p> : null}
      {ready && !ready.domains.length ? <p className="cab-quiet">No custom domains connected yet.</p> : null}
      {ready && ready.domains.length ? (
        <ul className="cab-secrets__list">
          {ready.domains.map((item) => (
            <DomainRow key={item.id}
                       item={item}
                       cnameTarget={ready.cnameTarget}
                       owner={ready.owner}
                       busy={busy}
                       notice={notices[item.id] ?? null}
                       onVerify={(id) => void verifyDomain(id)}
                       onRemove={(id) => void runUpdate(() => client.remove(id))} />
          ))}
        </ul>
      ) : null}
      {ready?.owner ? <AddDomainForm busy={busy}
                                     onAdd={(domain) => runUpdate(() => client.add(domain))} /> : null}
      {ready && !ready.owner ? <p className="cab-secrets__hint">Only a site owner can add, verify, or remove custom domains.</p> : null}
      {problem ? <p className="cab-secrets__problem"
                    role="alert">{problem}</p> : null}
    </section>
  );
}
