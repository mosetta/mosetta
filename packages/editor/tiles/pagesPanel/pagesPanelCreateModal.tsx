// Create page / prefab modal for PagesPanel.
import { FormEvent, ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { useDi } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { EServerActionStart } from '@mosetta/server-action/client';
import { ENTITY_NAME_RE, PREFAB_CANVAS_PATTERN } from '@mosetta/content';
import type { ITileReference } from '@mosetta/core';
import { formatBlueprintRef, parseBlueprintRef } from '@mosetta/runtime/naming';
import { createPageToken, listComponentsToken } from '../content/contentCommon';
import { noticesOf } from '../content/editingNotices';
import { useSelectedScope } from '../workbench/selectedScope';
import { PagesSearch } from './pagesSearch';
import type { IEntityWords, IRouteVm } from './pagesPanelModel';
import { HighlightedPath } from './pagesPanelPrimitives';

export interface ICreateModalProps {
  readonly words: IEntityWords;
  readonly routes: readonly IRouteVm[];
  readonly own: ITileReference;
  readonly onClose: () => void;
  readonly onJump: (name: string) => void;
  readonly onCreated: (name: string, draftId: string) => void;
}

const CREATABLE_PATTERN_RE = /^\/\S*$/;
const PATH_REFUSED_RE = /[\s#]/;
const NAME_REFUSED_RE = /[^A-Za-z0-9]/;

function CreateModalFeedback({ byName, trimmed, exact, existing, creatable, name, onJump }: {
  readonly byName: boolean;
  readonly trimmed: string;
  readonly exact: IRouteVm | null;
  readonly existing: ReturnType<typeof PagesSearch.rankPaths<IRouteVm>>;
  readonly creatable: boolean;
  readonly name: string | null;
  readonly onJump: (name: string) => void;
}): ReactElement {
  return (
    <>
      {exact ? (
        <button type="button"
                className="pages-panel__modal-hint"
                data-test-id="pages-create-exists"
                onClick={() => onJump(exact.entity.name)}>
          {exact.pattern} already exists — go to it
        </button>
      ) : null}
      {!exact && existing.length > 0 ? (
        <ul className="pages-panel__modal-list"
            data-test-id="pages-create-suggestions">
          {existing.slice(0, 6).map(({ item, match }) => (
            <li key={item.entity.name}>
              <button type="button"
                      className="pages-panel__modal-item"
                      data-page={item.entity.name}
                      onClick={() => onJump(item.entity.name)}>
                <HighlightedPath path={item.pattern}
                                 match={match} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {name ? (
        <div className="pages-panel__modal-name"
             data-test-id="pages-create-name"
             data-name={name}>
          {byName ? 'The prefab goes by ' : 'The page will be named '}
          <code>{name}</code>
          {byName ? ' — its address in the workbench' : ' — its address in the workbench; the route is what readers see'}
        </div>
      ) : null}
      {byName && trimmed && !exact && !creatable ? (
        <div className="pages-panel__modal-hint"
             data-test-id="pages-create-name-hint">
          A prefab's name: a lowercase letter first, then letters and digits — blogFrame, buyButton
        </div>
      ) : null}
    </>
  );
}

function useCreateDraftSetup(own: ITileReference) {
  const components = useServerAction({ token: listComponentsToken, input: {} });
  const availableComponents = components.isSuccess() && components.serverData.ok ? components.serverData.components : null;
  const componentsError = components.isError()
    ? components.serverError.code
    : components.isSuccess() && !components.serverData.ok ? components.serverData.code : null;
  const rootId = useMemo(() => {
    const listed = availableComponents?.filter((c) => c.isRoot).map((c) => c.id) ?? [];
    const fallback = formatBlueprintRef({ pkg: own.namespace, version: own.version, tile: 'page' });
    return listed.find((id) => parseBlueprintRef(id)?.pkg !== own.namespace) ?? listed[0] ?? fallback;
  }, [availableComponents, own.namespace, own.version]);
  return { availableComponents, componentsError, rootId };
}

function submitButtonLabel(options: {
  readonly loading: boolean;
  readonly ready: boolean;
  readonly hasError: boolean;
  readonly noun: string;
}): string {
  if (options.loading) return 'Creating…';
  if (!options.ready && !options.hasError) return 'Preparing…';
  return `Create the ${options.noun}`;
}

export function CreateModal({ words, routes, own, onClose, onJump, onCreated }: ICreateModalProps): ReactElement {
  const { kind, noun } = words;
  const scopeId = useSelectedScope();
  const byName = kind === 'prefabs';
  const [value, setValue] = useState(byName ? '' : '/');
  const { availableComponents, componentsError, rootId } = useCreateDraftSetup(own);
  const create = useServerAction({ token: createPageToken, start: EServerActionStart.START_MANUAL });
  const inputRef = useRef<HTMLInputElement>(null);
  const createdRef = useRef<string | null>(null);
  useEffect(() => inputRef.current?.focus(), []);
  const notices = noticesOf(useDi(DI_CONTAINER_TOKEN));

  const refuse = (e: FormEvent<HTMLInputElement>): void => {
    const native = e.nativeEvent as InputEvent;
    if (native.data == null || !(byName ? NAME_REFUSED_RE : PATH_REFUSED_RE).test(native.data)) return;
    e.preventDefault();
    if (native.inputType === 'insertFromPaste') {
      notices?.show('refuse', byName
        ? 'That cannot be a prefab name: letters and digits only'
        : 'That cannot be a page path: no spaces, no #');
    }
  };

  const trimmed = value.trim();
  const existing = useMemo(() => PagesSearch.rankPaths(routes, trimmed, (route) => route.pattern), [routes, trimmed]);
  const exact = routes.find((route) => route.pattern === trimmed) ?? null;
  const creatable = !exact && (byName ? ENTITY_NAME_RE.test(trimmed) : CREATABLE_PATTERN_RE.test(trimmed));
  const taken = useMemo(() => new Set(routes.map((route) => route.entity.name)), [routes]);
  const name = creatable ? (byName ? trimmed : PagesSearch.nameFromPattern(trimmed, taken)) : null;

  useEffect(() => {
    if (create.isSuccess() && create.serverData.ok && createdRef.current !== null) {
      const created = createdRef.current;
      createdRef.current = null;
      onCreated(created, create.serverData.draftId);
    }
  }, [create]);

  const submit = (): void => {
    if (!name || create.isLoading() || !availableComponents) return;
    createdRef.current = name;
    create.start!({
      scopeId,
      name,
      page: { id: name, reference: rootId, pattern: byName ? PREFAB_CANVAS_PATTERN : trimmed, children: [] },
      kind,
      ...(byName ? {} : { preset: true }),
    });
  };

  const createError = create.isError()
    ? create.serverError.code
    : create.isSuccess() && !create.serverData.ok ? create.serverData.code : null;

  return (
    <div className="pages-panel__modal-overlay"
         data-test-id="pages-create-modal"
         onClick={onClose}>
      <div className="pages-panel__modal"
           role="dialog"
           aria-label={`Create a ${noun}`}
           onClick={(e) => e.stopPropagation()}>
        <div className="pages-panel__modal-title">Create a {noun}</div>
        <input ref={inputRef}
               className="pages-panel__modal-input"
               data-test-id="pages-create-input"
               type="text"
               placeholder={byName ? 'nameOfTheNewPrefab' : '/path/of/the/new/page'}
               value={value}
               spellCheck={false}
               onBeforeInput={refuse}
               onChange={(e) => setValue(e.target.value)}
               onKeyDown={(e) => {
                 if (e.key === 'Escape') onClose();
                 if (e.key === 'Enter') submit();
               }} />
        <CreateModalFeedback byName={byName}
                             trimmed={trimmed}
                             exact={exact}
                             existing={existing}
                             creatable={creatable}
                             name={name}
                             onJump={onJump} />
        <button type="button"
                className="pages-panel__button pages-panel__button--primary pages-panel__modal-submit"
                data-test-id="pages-create-submit"
                disabled={!creatable || create.isLoading() || !availableComponents}
                onClick={submit}>
          {submitButtonLabel({ loading: create.isLoading(), ready: Boolean(availableComponents), hasError: Boolean(componentsError), noun })}
        </button>
        {componentsError && <div className="pages-panel__error">Could not prepare the {noun}: {componentsError}</div>}
        {createError && <div className="pages-panel__error">create failed: {createError}</div>}
      </div>
    </div>
  );
}
