import type { ReactElement, ReactNode, RefObject } from 'react';
import type { TMediaKind } from '@mosetta/content/media';
import { LoadingSkeleton, Select } from '@mosetta/ui';
import { MediaCatalog } from './mediaModel';
import type { IMediaItem } from './mediaModel';
import { MediaPreview, MediaProblem } from './mediaPreview';
import { MediaVirtualGrid } from './mediaVirtualGrid';
import type { IMediaPagesState } from './useMediaPages';

function MediaTile({ item, onSelect }: {
  readonly item: IMediaItem;
  readonly onSelect: (item: IMediaItem) => void;
}): ReactElement {
  return (
    <button type="button"
            className="wb-media__tile"
            data-test-id="media-item"
            data-resource-id={item.resourceId}
            onClick={() => onSelect(item)}>
      <MediaPreview item={item} />
      <span className="wb-media__caption">
        <strong className="wb-media__title">{item.title}</strong>
        <span className="wb-card__meta mp-meta wb-media__name">{item.originalName}</span>
        <span className="wb-card__meta mp-meta">{MediaCatalog.summary(item)}</span>
        <span className="wb-media__badges">
          <span className={item.published ? 'wb-pill wb-pill--on mp-pill mp-pill--on' : 'wb-pill mp-pill'}>
            {item.published ? 'Published' : 'Private'}
          </span>
          <span className="wb-card__meta mp-meta">{MediaCatalog.usageLabel(item)}</span>
        </span>
      </span>
    </button>
  );
}

export function MediaBrowserToolbar(props: {
  readonly searchRef?: RefObject<HTMLInputElement | null>;
  readonly fixedKind?: TMediaKind;
  readonly query: string;
  readonly kind: string;
  readonly publication: string;
  readonly unused: boolean;
  readonly hasUploader: boolean;
  readonly onQuery: (value: string) => void;
  readonly onKind: (value: string) => void;
  readonly onPublication: (value: string) => void;
  readonly onUnused: (value: boolean) => void;
  readonly onUploadClick: () => void;
}): ReactElement {
  return (
    <div className="wb-media__toolbar">
      <input ref={props.searchRef}
             type="search"
             className="wb-input mp-input"
             data-test-id="media-search"
             value={props.query}
             aria-label="Search media"
             placeholder="Search by name, title or description"
             onChange={(event) => props.onQuery(event.target.value)} />
      {!props.fixedKind && (
        <Select ariaLabel="Media type"
                testId="media-type"
                value={props.kind}
                onChange={props.onKind}
                options={[{ value: '', label: 'All types' }, { value: 'image', label: 'Images' }, { value: 'video', label: 'Videos' }]} />
      )}
      <Select ariaLabel="Publication"
              testId="media-publication"
              value={props.publication}
              onChange={props.onPublication}
              options={[{ value: '', label: 'All statuses' }, { value: 'published', label: 'Published' }, { value: 'private', label: 'Private' }]} />
      <label className="wb-media__unused">
        <input type="checkbox"
               checked={props.unused}
               data-test-id="media-unused"
               onChange={(event) => props.onUnused(event.target.checked)} />
        Unused only
      </label>
      {props.hasUploader && (
        <button type="button"
                className="wb-button wb-button--main mp-btn mp-btn--primary"
                data-test-id="media-upload"
                onClick={props.onUploadClick}>
          Upload file
        </button>
      )}
    </div>
  );
}

export function MediaBrowserBody({
  state,
  items,
  hasFilters,
  loadingFallback,
  uploadOpen,
  onSelect,
  onRefresh,
  onLoadMore,
}: {
  readonly state: IMediaPagesState;
  readonly items: readonly IMediaItem[];
  readonly hasFilters: boolean;
  readonly loadingFallback?: ReactNode;
  readonly uploadOpen: boolean;
  readonly onSelect: (item: IMediaItem) => void;
  readonly onRefresh: () => void;
  readonly onLoadMore: () => void;
}): ReactElement {
  const countLabel = items.length < state.totalCount
    ? `Showing ${items.length} of ${state.totalCount} files`
    : `${state.totalCount} ${state.totalCount === 1 ? 'file' : 'files'}`;
  return (
    <>
      {state.status === 'ready' && state.totalCount > 0 && (
        <p className="wb-card__meta mp-meta wb-media__count"
           data-test-id="media-count">{countLabel}</p>
      )}
      {state.status === 'failed' && <MediaProblem message={state.message}
                                                  retry={onRefresh} />}
      {state.status === 'loading' && state.items.length === 0 && (
        loadingFallback ?? <LoadingSkeleton variant="card"
                                            label="Loading project media" />
      )}
      {state.status === 'ready' && items.length === 0 && (
        <p className="wb-empty mp-empty"
           role="status">
          {hasFilters ? 'No files match your filters.' : 'No files yet. Upload an image or video to get started.'}
        </p>
      )}
      {items.length > 0 && (
        <MediaVirtualGrid items={items}
                          keyOf={(item) => item.reference}
                          renderItem={(item) => <MediaTile item={item}
                                                           onSelect={onSelect} />}
                          hasMore={state.nextCursor !== null}
                          loadingMore={state.loadingMore}
                          onLoadMore={onLoadMore}
                          busy={uploadOpen} />
      )}
    </>
  );
}
