import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';
import type { TMediaKind } from '@mosetta/content/media';
import type { IMediaUpload } from '@mosetta/react/editor';
import { MediaBrowserBody, MediaBrowserToolbar } from './mediaBrowserParts';
import { MediaDetailModal } from './mediaDetailModal';
import { MediaCatalog, MediaLibraryClient } from './mediaModel';
import type { IMediaItem, IMediaPickedMeta, IMediaUsage } from './mediaModel';
import { MediaUploadModal } from './mediaUploadModal';
import { readItemQueryParam, syncItemQueryParam, useMediaPages } from './useMediaPages';

export interface IMediaBrowserProps {
  readonly search?: RefObject<HTMLInputElement | null>;
  readonly uploader?: IMediaUpload | null;
  readonly kind?: TMediaKind;
  readonly scopeClassName?: string;
  readonly usageHref?: (usage: IMediaUsage) => string;
  readonly loadingFallback?: ReactNode;
  readonly onPick?: (reference: string, meta?: IMediaPickedMeta) => void;
  readonly onBusy?: (busy: boolean) => void;
}

function useItemQuerySync(
  isLibraryMode: boolean,
  loadedItems: readonly IMediaItem[],
  onFound: (item: IMediaItem) => void,
): void {
  useEffect(() => {
    if (!isLibraryMode) return undefined;
    const paramId = readItemQueryParam();
    if (!paramId) return undefined;
    const fromLoaded = loadedItems.find((item) => item.resourceId === paramId);
    if (fromLoaded) {
      onFound(fromLoaded);
      return undefined;
    }
    const controller = new AbortController();
    void MediaLibraryClient.get(paramId, controller.signal).then((fetched) => {
      if (!controller.signal.aborted && fetched) onFound(fetched);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [isLibraryMode, loadedItems, onFound]);
}

function MediaBrowserModals({
  isLibraryMode,
  selectedItem,
  uploadOpen,
  props,
  closeDetails,
  openDetails,
  setSelectedItem,
  setUploadOpen,
  patchItem,
  removeItem,
  refresh,
}: {
  readonly isLibraryMode: boolean;
  readonly selectedItem: IMediaItem | null;
  readonly uploadOpen: boolean;
  readonly props: IMediaBrowserProps;
  readonly closeDetails: () => void;
  readonly openDetails: (item: IMediaItem) => void;
  readonly setSelectedItem: (item: IMediaItem) => void;
  readonly setUploadOpen: (open: boolean) => void;
  readonly patchItem: (next: IMediaItem) => void;
  readonly removeItem: (id: string) => void;
  readonly refresh: () => void;
}): ReactElement {
  return (
    <>
      {isLibraryMode && selectedItem && (
        <MediaDetailModal item={selectedItem}
                          scopeClassName={props.scopeClassName}
                          usageHref={props.usageHref}
                          onClose={closeDetails}
                          onUpdated={(next) => {
                            setSelectedItem(next);
                            patchItem(next);
                          }}
                          onDeleted={removeItem} />
      )}
      {props.uploader && (
        <MediaUploadModal open={uploadOpen}
                          uploader={props.uploader}
                          kind={props.kind}
                          scopeClassName={props.scopeClassName}
                          onClose={() => {
                            setUploadOpen(false);
                            props.onBusy?.(false);
                          }}
                          onUseExisting={(existing) => {
                            setUploadOpen(false);
                            if (props.onPick) props.onPick(existing.reference, MediaCatalog.metaOf(existing));
                            else openDetails(existing);
                          }}
                          onUploaded={(reference, item) => {
                            setUploadOpen(false);
                            if (props.onPick) props.onPick(reference, item ? MediaCatalog.metaOf(item) : undefined);
                            else refresh();
                          }} />
      )}
    </>
  );
}

/** Cursor-paginated, virtualized media browser with detail and upload modals. */
export function MediaBrowser(props: IMediaBrowserProps): ReactElement {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<string>(props.kind ?? '');
  const [publication, setPublication] = useState('');
  const [unused, setUnused] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [selectedItem, setSelectedItem] = useState<IMediaItem | null>(null);
  const restoreFocusId = useRef<string | null>(null);

  const filter = useMemo(() => ({ query, kind, publication, unused }), [query, kind, publication, unused]);
  const { state, loadMore, refresh, patchItem, removeItem } = useMediaPages(filter);
  const isLibraryMode = !props.onPick;

  const selectInitial = useCallback((item: IMediaItem): void => {
    setSelectedItem((current) => current ?? item);
  }, []);
  useItemQuerySync(isLibraryMode, state.items, selectInitial);

  const openDetails = useCallback((item: IMediaItem): void => {
    restoreFocusId.current = item.resourceId;
    setSelectedItem(item);
    syncItemQueryParam(item.resourceId);
  }, []);

  const closeDetails = useCallback((): void => {
    setSelectedItem(null);
    syncItemQueryParam(null);
    const id = restoreFocusId.current;
    if (!id) return;
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-test-id="media-item"][data-resource-id="${id}"]`)?.focus({ preventScroll: true });
    });
  }, []);

  const items = useMemo(() => MediaCatalog.filter(state.items, filter), [state.items, filter]);
  const handleSelect = useCallback((item: IMediaItem): void => {
    if (props.onPick) props.onPick(item.reference, MediaCatalog.metaOf(item));
    else openDetails(item);
  }, [props.onPick, openDetails]);
  const hasFilters = Boolean(query.trim() || (!props.kind && kind) || publication || unused);

  return (
    <div className="wb-media">
      <MediaBrowserToolbar searchRef={props.search}
                           fixedKind={props.kind}
                           query={query}
                           kind={kind}
                           publication={publication}
                           unused={unused}
                           hasUploader={Boolean(props.uploader)}
                           onQuery={setQuery}
                           onKind={setKind}
                           onPublication={setPublication}
                           onUnused={setUnused}
                           onUploadClick={() => setUploadOpen(true)} />
      <MediaBrowserBody state={state}
                        items={items}
                        hasFilters={hasFilters}
                        loadingFallback={props.loadingFallback}
                        uploadOpen={uploadOpen}
                        onSelect={handleSelect}
                        onRefresh={refresh}
                        onLoadMore={loadMore} />
      <MediaBrowserModals isLibraryMode={isLibraryMode}
                          selectedItem={selectedItem}
                          uploadOpen={uploadOpen}
                          props={props}
                          closeDetails={closeDetails}
                          openDetails={openDetails}
                          setSelectedItem={setSelectedItem}
                          setUploadOpen={setUploadOpen}
                          patchItem={patchItem}
                          removeItem={removeItem}
                          refresh={refresh} />
    </div>
  );
}
