// Shared grant/role/status presentation components and publisher/consumer panels for palette servers.
import { useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { TWorkbenchRoles } from '@mosetta/content/workbench';
import { Errors } from '@mosetta/core';
import { useWorkbenchNavigate } from './apiClient';
import { paletteServerClient, PaletteServerModel, useAsked } from './paletteServerClient';
import type { IInstallationShown, IListedModule, IPaletteOffer, ITakenPalette } from './paletteServerClient';

/** Renders a palette grant as human-readable permission lines and tool chips. */
export function GrantWords({ grant, modules }: { grant: readonly string[]; modules: readonly IListedModule[] | null }): ReactElement {
  if (!grant.length) return <p className="wb-note">Nothing on the site: it works with its own data only.</p>;
  return (
    <ul className="services-grant"
        data-test-id="services-grant">
      {grant.map((word) => {
        const door = PaletteServerModel.DOORS[word];
        if (door) {
          return (
            <li key={word}
                className="services-grant__line"
                data-grant={word}>
              <span className="services-grant__title">{door.title}</span>
              <span className="services-grant__about">{door.about}</span>
            </li>
          );
        }
        const { brand, tile } = PaletteServerModel.parseGrantWord(word);
        const tools = modules ? PaletteServerModel.toolsOf(word, modules) : [];
        const changing = tools.filter((t) => t.changes).length;
        return (
          <li key={word}
              className="services-grant__line"
              data-grant={word}>
            <span className="services-grant__title">{tile ? `${tile} of the palette ${brand}` : `Everything of the palette ${brand}`}</span>
            <span className="services-grant__about">
              {modules === null
                ? 'Its tools on the site that adds it, as the person using it.'
                : tools.length
                  ? `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'} of this site, ${changing ? `${changing} of them change it` : 'all of them only read'}:`
                  : 'This site has nothing of it now — it gets nothing here until the site has.'}
            </span>
            {tools.length ? (
              <span className="wb-card__chips">
                {tools.map((t) => (
                  <span key={t.name}
                        className={`wb-chip${t.changes ? ' wb-chip--change' : ''}`}
                        title={t.changes ? 'Changes the site' : 'Only reads'}>{t.name}</span>
                ))}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function RoleChips({ roles }: { roles: TWorkbenchRoles | undefined }): ReactElement | null {
  const shown = PaletteServerModel.rolesOf(roles);
  return shown.length ? (
    <span className="wb-card__chips">
      {shown.map((role) => (
        <span key={role}
              className="wb-chip wb-chip--role"
              title={PaletteServerModel.ROLE_WORDS[role]}>{PaletteServerModel.ROLE_CHIPS[role]}</span>
      ))}
    </span>
  ) : null;
}

function StatePill({ state }: { state: string | undefined }): ReactElement | null {
  if (state === undefined) return null;
  const [modifier, words] = state === 'active' ? ['on', 'Working']
    : state === 'unreachable' ? ['warn', 'Publisher not answering']
      : state === 'removed' ? ['off', 'Ended at its publisher']
        : state === 'unknown' ? ['off', 'Unknown to its publisher']
          : ['off', 'Stopped by its publisher'];
  return (
    <span className={`wb-pill wb-pill--${modifier}`}
          data-test-id="services-state"
          data-state={state}>{words}</span>
  );
}

function InstallationPill({ status }: { status: string }): ReactElement {
  const [modifier, words] = status === 'active' ? ['on', 'Using it']
    : status === 'removed' ? ['', 'Disconnected it']
      : status === 'revoked' ? ['off', 'Stopped by you']
        : ['off', status];
  return <span className={`wb-pill${modifier ? ` wb-pill--${modifier}` : ''}`}>{words}</span>;
}

export function Facts({ rows }: { rows: readonly (readonly [string, ReactNode])[] }): ReactElement {
  return (
    <dl className="wb-facts">
      {rows.map(([term, value]) => [<dt key={`${term}-t`}>{term}</dt>, <dd key={`${term}-d`}>{value}</dd>])}
    </dl>
  );
}

/** a palette whose server runs at its publisher: where, how it stands, what it may do here, disconnecting */
export function ServerAtPublisher({ taken, path, mayChange, modules }: {
  taken: ITakenPalette;
  path: string;
  mayChange: boolean;
  modules: readonly IListedModule[] | null;
}): ReactElement {
  const go = useWorkbenchNavigate();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const disconnect = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await paletteServerClient.disconnect(path, taken.brand);
      go(PaletteServerModel.paletteHref(), true);
    } catch (caught) {
      setProblem(Errors.toError(caught).message);
      setBusy(false);
    }
  };
  return (
    <section className={`wb-panel palette-server${busy ? ' wb-busy' : ''}`}
             aria-busy={busy}
             data-test-id="palette-server"
             data-server="publisher"
             data-brand={taken.brand}>
      <div className="wb-card__top">
        <h2 className="wb-panel__title">{`Its server runs at ${PaletteServerModel.hostOf(taken.publisher)}`}</h2>
        <StatePill state={taken.state} />
      </div>
      <p className="wb-panel__lead">Not on this site: the site that publishes it runs it, and it works here as the person who uses it — never beyond what that person may do here, and only as far as this site allowed.</p>
      <Facts rows={[
        ['Published by', (
          <a key="p"
             href={taken.publisher}
             target="_blank"
             rel="noreferrer">{PaletteServerModel.hostOf(taken.publisher)}</a>
        )],
        ['Version', taken.version],
        ['Added', taken.byDefault
          ? `${PaletteServerModel.dayOf(taken.at)} — the platform gives it every site`
          : `${PaletteServerModel.dayOf(taken.at)} by ${taken.by}`],
      ]} />
      <RoleChips roles={taken.workbench} />
      {taken.state && taken.state !== 'active' ? (
        <p className="wb-panel__lead">
          {taken.state === 'unreachable'
            ? 'Its publisher does not answer now: its blocks and tools fail until it does.'
            : 'Its publisher no longer serves this site: its blocks and tools are refused. Disconnect it, or ask the publisher.'}
        </p>
      ) : null}
      <details className="palette-server__grant"
               data-test-id="palette-server-grant">
        <summary>{`What it may do on this site — ${PaletteServerModel.permissionsLabel(taken.grant.length)}`}</summary>
        <GrantWords grant={taken.grant}
                    modules={modules} />
      </details>
      {problem ? <p className="wb-problem"
                    role="alert">{problem}</p> : null}
      {mayChange ? (
        asking ? (
          <div className="wb-actions">
            <span>{`Disconnect it? Its blocks leave the site and it can do nothing here any more.${taken.byDefault ? ' The platform will not add it again until you do.' : ''}`}</span>
            <button type="button"
                    className="wb-button wb-button--danger"
                    data-test-id="services-disconnect-confirm"
                    onClick={() => void disconnect()}>Disconnect</button>
            <button type="button"
                    className="wb-button"
                    onClick={() => setAsking(false)}>Keep it</button>
          </div>
        ) : (
          <div className="wb-actions">
            <button type="button"
                    className="wb-button"
                    data-test-id="services-disconnect"
                    onClick={() => setAsking(true)}>Disconnect…</button>
          </div>
        )
      ) : null}
    </section>
  );
}

function InstallationsTable({ rows, mayChange, busy, onChange }: {
  rows: readonly IInstallationShown[];
  mayChange: boolean;
  busy: string | null;
  onChange: (installation: IInstallationShown) => void;
}): ReactElement {
  return (
    <table className="wb-table">
      <thead>
        <tr>
          <th>Site</th>
          <th>Version</th>
          <th>Added</th>
          <th>State</th>
          <th aria-label="Change" />
        </tr>
      </thead>
      <tbody>
        {rows.map((installation) => (
          <tr key={installation.id}
              data-test-id="services-installation"
              data-installation={installation.id}>
            <td>
              <a href={installation.consumer}
                 target="_blank"
                 rel="noreferrer">{PaletteServerModel.hostOf(installation.consumer)}</a>
            </td>
            <td>{installation.version}</td>
            <td>{`${PaletteServerModel.dayOf(installation.createdAt)}${installation.person ? ` by ${installation.person.login}` : ''}`}</td>
            <td><InstallationPill status={installation.status} /></td>
            <td>
              {mayChange && (installation.status === 'active' || installation.status === 'revoked') ? (
                <button type="button"
                        className="wb-button"
                        data-test-id="services-installation-change"
                        disabled={busy !== null}
                        onClick={() => onChange(installation)}>{installation.status === 'active' ? 'Stop serving' : 'Serve again'}</button>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** a palette of this site's other sites add, its server running here */
export function ServerForOthers({ offer, path }: { offer: IPaletteOffer; path: string }): ReactElement {
  const asked = useAsked<{ installations: IInstallationShown[]; mayChange: boolean }>(`${path}?installations`);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const all = (asked.value?.installations ?? []).filter((i) => i.brand === offer.brand);
  const rows = all.filter((i) => i.status !== 'removed');
  const ended = all.filter((i) => i.status === 'removed');
  const change = async (installation: IInstallationShown): Promise<void> => {
    setBusy(installation.id);
    setProblem(null);
    try {
      await paletteServerClient.changeInstallation(path, installation);
      await asked.reload();
    } catch (caught) {
      setProblem(Errors.toError(caught).message);
    }
    setBusy(null);
  };
  return (
    <section className={`wb-panel palette-server${busy !== null ? ' wb-busy' : ''}`}
             aria-busy={busy !== null}
             data-test-id="palette-server"
             data-server="others"
             data-brand={offer.brand}>
      <h2 className="wb-panel__title">Other sites add it from here</h2>
      <p className="wb-panel__lead">{`Its server runs on this site, on this site's keys, for every site that adds it — version ${offer.version} is offered.`}</p>
      <RoleChips roles={offer.workbench} />
      <details className="palette-server__grant">
        <summary>{`What it asks of a site — ${PaletteServerModel.permissionsLabel(offer.grant.length)}`}</summary>
        <GrantWords grant={offer.grant}
                    modules={null} />
      </details>
      {asked.failed ? <p className="wb-problem">{`Could not read who uses it: ${asked.failed}`}</p> : null}
      {problem ? <p className="wb-problem"
                    role="alert">{problem}</p> : null}
      {!asked.value && !asked.failed ? <p className="wb-note">Reading who uses it…</p> : null}
      {asked.value && !rows.length ? <p className="wb-note">{ended.length ? 'No site uses it now.' : 'No site has added it yet.'}</p> : null}
      {rows.length ? (
        <div data-test-id="services-installations">
          <InstallationsTable rows={rows}
                              mayChange={Boolean(asked.value?.mayChange)}
                              busy={busy}
                              onChange={(installation) => void change(installation)} />
        </div>
      ) : null}
      {ended.length ? (
        <details className="services-ended"
                 data-test-id="services-ended">
          <summary>{`Ended (${ended.length}) — sites that disconnected it, or moved to a newer version`}</summary>
          <InstallationsTable rows={ended}
                              mayChange={false}
                              busy={busy}
                              onChange={() => undefined} />
        </details>
      ) : null}
    </section>
  );
}
