/**
 * @ui-surface workbench.secrets — Project secrets and server settings management in Workbench
 * @ui-case workbench.secrets.crud-and-masking — Owner creates, rotates, and removes secrets with sealed masking and confirmation warning
 * @ui-case workbench.secrets.grouping-search-and-tile-select — Create form sits at top with tile Select per scope; secrets render in expanded scope groups by default and switch to a flat aligned table on search
 * @ui-case workbench.secrets.permission-and-unavailable — Users without secrets.manage see read-only stub and hosts without root key show 501 unavailable state
 */
// Workbench Secrets screen (`/workbench/secrets`): portable Layer 3 UI over `/__mosetta__/secrets`.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { useDiOptional } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { useHostDescription } from '../workbench/projectInfo';
import { WorkbenchFlags } from '../workbench/workbenchIcons';
import { listComponentsToken } from './contentCommon';
import { SecretsPolicy, WORKBENCH_SECRETS_PATH, WorkbenchSecretsClient } from './secretsClient';
import type { IProjectSecret, TSecretsState } from './secretsClient';
import { SecretForm } from './secretsForm';
import type { IRotateTarget } from './secretsForm';
import { SecretsList } from './secretsList';
import '../workbenchHome/workbenchAccess.css';
import { WorkbenchSkeleton } from './workbenchSkeleton';
import './workbenchPage.css';
import './secretsView.css';

interface ICatalogMeta {
  readonly namespaces: readonly string[];
  readonly tilesByNamespace: Readonly<Record<string, readonly string[]>>;
}

function CatalogMetaLoader({ onCatalog }: { readonly onCatalog: (meta: ICatalogMeta) => void }): null {
  const catalog = useServerAction({ token: listComponentsToken, input: { types: ['component', 'server'] } });
  const ok = catalog.isSuccess() && catalog.serverData.ok;
  const distributions = ok ? catalog.serverData.distributions ?? [] : [];
  const components = ok ? catalog.serverData.components ?? [] : [];
  useEffect(() => {
    if (!ok) return;
    onCatalog({
      namespaces: distributions.filter((d) => !d.internal).map((d) => d.namespace),
      tilesByNamespace: SecretsPolicy.collectTilesByNamespace(components),
    });
  }, [ok, distributions, components, onCatalog]);
  return null;
}

function SecretsReadOnlyStub({ message }: { readonly message: string }): ReactElement {
  return (
    <div className="wb-panel wb-secrets__stub"
         data-test-id="wb-secrets-forbidden"
         role="status">
      <h2 className="wb-panel__title">Available to roles with <code>secrets.manage</code></h2>
      <p className="wb-panel__lead">
        Viewing, creating, rotating, and removing project secrets requires the <code>secrets.manage</code> permission.
        Ask a project owner to grant this permission if you need access.
      </p>
      {message ? <p className="wb-note">{message}</p> : null}
    </div>
  );
}

function SecretsUnavailableStub({ message }: { readonly message: string }): ReactElement {
  return (
    <div className="wb-panel wb-secrets__stub"
         data-test-id="wb-secrets-unavailable"
         role="status">
      <h2 className="wb-panel__title">Secrets storage is not configured on this host</h2>
      <p className="wb-panel__lead">
        {message || 'This host has no secrets root key configured (501 NO_SECRETS). Configure SECRETS_KEK or SECRETS_KEY on the host to manage secrets.'}
      </p>
    </div>
  );
}

function useSecretsState(options: {
  readonly known: boolean;
  readonly info: ReturnType<typeof useHostDescription>['info'];
  readonly client: WorkbenchSecretsClient;
  readonly revision: number;
}): [TSecretsState, (next: TSecretsState) => void] {
  const { known, info, client, revision } = options;
  const [state, setState] = useState<TSecretsState>({ state: 'loading' });

  useEffect(() => {
    if (!known) {
      setState({ state: 'loading' });
      return undefined;
    }
    const allowed = SecretsPolicy.canManage(info?.may);
    if (allowed === false) {
      setState({ state: 'forbidden', message: '' });
      return undefined;
    }
    if (info && !info.capabilities.secrets) {
      setState({ state: 'unavailable', message: 'This host does not expose a secrets store.' });
      return undefined;
    }
    let alive = true;
    setState({ state: 'loading' });
    void client.list().then(
      (secrets) => {
        if (alive) setState({ state: 'ready', secrets });
      },
      (caught: unknown) => {
        if (alive) setState(WorkbenchSecretsClient.classifyError(caught));
      },
    );
    return () => {
      alive = false;
    };
  }, [known, info, client, revision]);

  return [state, setState];
}

function SecretsHeader({ count }: { readonly count: number | null }): ReactElement {
  return (
    <header className="wb-page__header">
      <div>
        <h1 className="wb-page__heading">{count !== null ? `Secrets\u00A0· ${count}` : 'Secrets'}</h1>
        <p className="wb-page__intro">
          Values the site&apos;s server code asks for by name — a database token, an API key, or a plain setting.
          Sealed secrets are encrypted on the server and never shown again; rotate them by saving a new value under the same name.
        </p>
      </div>
    </header>
  );
}

interface ISecretsContentProps {
  readonly state: TSecretsState;
  readonly own: string;
  readonly namespaces: readonly string[];
  readonly tilesByNamespace: Readonly<Record<string, readonly string[]>>;
  readonly busy: boolean;
  readonly rotating: IRotateTarget | null;
  readonly problem: string | null;
  readonly onRetry: () => void;
  readonly onRotate: (target: IRotateTarget) => void;
  readonly onCancelRotate: () => void;
  readonly onRemove: (scope: string, name: string) => Promise<boolean>;
  readonly onSave: (input: { readonly scope: string; readonly name: string; readonly value: string; readonly secret: boolean }) => Promise<boolean>;
}

function SecretsContent(props: ISecretsContentProps): ReactElement {
  const { state, own, namespaces, tilesByNamespace, busy, rotating, problem, onRetry, onRotate, onCancelRotate, onRemove, onSave } = props;
  if (state.state === 'loading') {
    return <WorkbenchSkeleton variant="table"
                              label="Loading secrets"
                              testId="wb-secrets-loading" />;
  }
  if (state.state === 'forbidden') return <SecretsReadOnlyStub message={state.message} />;
  if (state.state === 'unavailable') return <SecretsUnavailableStub message={state.message} />;
  if (state.state === 'failed') {
    return (
      <div className="wb-problem wb-actions"
           data-test-id="wb-secrets-failed"
           role="alert">
        <span>{`The secrets could not be loaded — ${state.message}`}</span>
        <button type="button"
                className="wb-button"
                data-test-id="wb-secrets-retry"
                onClick={onRetry}>Retry</button>
      </div>
    );
  }
  return (
    <div className="wb-secrets__body"
         data-test-id="site-secrets">
      <SecretForm own={own}
                  namespaces={namespaces}
                  tilesByNamespace={tilesByNamespace}
                  busy={busy}
                  rotating={rotating}
                  onCancelRotate={onCancelRotate}
                  onSave={onSave} />
      {problem ? <p className="wb-problem"
                    data-test-id="wb-secrets-problem"
                    role="alert">{problem}</p> : null}
      <SecretsList secrets={state.secrets}
                   own={own}
                   busy={busy}
                   onRotate={onRotate}
                   onRemove={onRemove} />
    </div>
  );
}

export function SecretsView(): ReactElement {
  const { info, known } = useHostDescription();
  const hasServerData = Boolean(useDiOptional(SERVER_DATA_MANAGER));
  const own = WorkbenchFlags.projectNameOf(info?.host ?? (typeof window === 'undefined' ? '' : window.location.host));
  const secretsUrl = info?.capabilities.secrets ?? WORKBENCH_SECRETS_PATH;
  const client = useMemo(() => new WorkbenchSecretsClient(secretsUrl), [secretsUrl]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useSecretsState({ known, info, client, revision });
  const [catalogMeta, setCatalogMeta] = useState<ICatalogMeta>({ namespaces: [], tilesByNamespace: {} });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [rotating, setRotating] = useState<IRotateTarget | null>(null);

  const runMutation = useCallback(async (action: () => Promise<readonly IProjectSecret[]>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      const secrets = await action();
      setState({ state: 'ready', secrets });
      return true;
    } catch (caught: unknown) {
      const classified = WorkbenchSecretsClient.classifyError(caught);
      if (classified.state === 'forbidden' || classified.state === 'unavailable') setState(classified);
      else setProblem(`Not saved — ${Errors.toError(caught).message}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [setState]);

  const currentSecrets = state.state === 'ready' ? state.secrets : [];
  const namespaces = useMemo(
    () => SecretsPolicy.collectNamespaces(own, catalogMeta.namespaces, currentSecrets),
    [own, catalogMeta.namespaces, currentSecrets],
  );

  return (
    <section className="wb-page wb-access wb-secrets"
             data-test-id="workbench-secrets"
             aria-busy={busy || state.state === 'loading'}>
      {hasServerData ? <CatalogMetaLoader onCatalog={setCatalogMeta} /> : null}
      <SecretsHeader count={state.state === 'ready' ? state.secrets.length : null} />
      <SecretsContent state={state}
                      own={own}
                      namespaces={namespaces}
                      tilesByNamespace={catalogMeta.tilesByNamespace}
                      busy={busy}
                      rotating={rotating}
                      problem={problem}
                      onRetry={() => setRevision((n) => n + 1)}
                      onRotate={setRotating}
                      onCancelRotate={() => setRotating(null)}
                      onRemove={(scope, name) => runMutation(() => client.remove(scope, name))}
                      onSave={(input) => runMutation(() => client.save(input))} />
    </section>
  );
}
