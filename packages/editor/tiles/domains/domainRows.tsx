import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import type { IProjectDomain } from './domainsCommon';

export function AddDomainForm({ busy, onAdd }: {
  readonly busy: boolean;
  readonly onAdd: (domain: string) => Promise<boolean>;
}): ReactElement {
  const [domain, setDomain] = useState('');
  const trimmed = domain.trim();
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!trimmed || busy) return;
    if (await onAdd(trimmed)) setDomain('');
  };
  return (
    <form className="wb-domains__form"
          onSubmit={(event) => void submit(event)}>
      <label className="wb-domains__field">
        <span>Custom domain</span>
        <input className="wb-input"
               data-test-id="workbench-domain-input"
               name="domain"
               value={domain}
               disabled={busy}
               maxLength={254}
               placeholder="shop.example.com"
               autoComplete="off"
               spellCheck={false}
               onChange={(event) => setDomain(event.target.value)} />
      </label>
      <button className="wb-button wb-button--main"
              type="submit"
              disabled={busy || !trimmed}>Add domain</button>
    </form>
  );
}

function DnsRecords({ item, cnameTarget, canManage }: {
  readonly item: IProjectDomain;
  readonly cnameTarget: string;
  readonly canManage: boolean;
}): ReactElement {
  return (
    <details className="wb-domains__records"
             data-test-id="workbench-domain-dns"
             open={item.status === 'pending' || undefined}>
      <summary>DNS records</summary>
      <dl>
        {canManage ? (
          <>
            <dt>Ownership <code>TXT</code></dt>
            <dd><code>{`_mosetta.${item.domain}`}</code><span aria-hidden="true">&nbsp;→ </span><code>{item.verificationToken}</code></dd>
          </>
        ) : null}
        <dt>Routing <code>CNAME</code></dt>
        <dd><code>{item.domain}</code><span aria-hidden="true">&nbsp;→ </span><code>{cnameTarget}</code></dd>
      </dl>
      <p className="wb-note">For a root domain, use your DNS provider&apos;s ALIAS, ANAME, or CNAME flattening.</p>
    </details>
  );
}

interface IDomainRowProps {
  readonly item: IProjectDomain;
  readonly cnameTarget: string;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly notice?: string;
  readonly onVerify: () => void;
  readonly onRemove: () => Promise<boolean>;
}

export function DomainRow({ item, cnameTarget, canManage, busy, notice, onVerify, onRemove }: IDomainRowProps): ReactElement {
  const [confirm, setConfirm] = useState(false);
  const verified = item.status === 'verified';
  return (
    <li className="wb-panel wb-domains__record"
        data-test-id="workbench-custom-domain"
        data-domain={item.domain}>
      <div className="wb-domains__record-head">
        <h3 className="wb-panel__title">{item.domain}</h3>
        <span className={`wb-pill ${verified ? 'wb-pill--on' : 'wb-pill--warn'}`}>
          {verified ? 'Ownership verified' : 'Pending DNS'}
        </span>
      </div>
      <DnsRecords item={item}
                  cnameTarget={cnameTarget}
                  canManage={canManage} />
      {verified ? (
        <p className="wb-note">
          Certificate status is unavailable here. Check HTTPS after the routing record has propagated.{' '}
          <a className="wb-domains__link"
             href={`https://${item.domain}`}
             target="_blank"
             rel="noreferrer"
             aria-label={`Open ${item.domain} over HTTPS`}>Open over HTTPS</a>
        </p>
      ) : <p className="wb-note">HTTPS is available only after ownership verification and DNS routing are complete.</p>}
      {notice ? <p className="wb-note"
                   role="status">{notice}</p> : null}
      {canManage ? (
        <div className="wb-actions">
          {!verified && !confirm ? <button className="wb-button"
                                           type="button"
                                           disabled={busy}
                                           onClick={onVerify}>Verify DNS</button> : null}
          {confirm ? (
            <>
              <span className="wb-note">Disconnect {item.domain} from this site?</span>
              <button className="wb-button wb-button--danger"
                      type="button"
                      disabled={busy}
                      onClick={() => void onRemove()}>Disconnect domain</button>
              <button className="wb-button"
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirm(false)}>Cancel</button>
            </>
          ) : (
            <button className="wb-button"
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirm(true)}>Disconnect</button>
          )}
        </div>
      ) : null}
    </li>
  );
}
