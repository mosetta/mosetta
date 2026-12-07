// Step-pinned inline interactive preview cards rendered inside fullscreen Feed messages.
import { useMemo } from 'react';
import type { ReactElement } from 'react';
import { lookOpenHref, previewOpenHref } from '@mosetta/content/preview';
import type { IOpenDoc } from './workbenchAddress';
import type { IFeedPinnedCode, IFeedPinnedPage, IFeedStepCard } from './assistantFeedModel';
import { OptionsScene, StageFrame, useStagePattern } from './assistantStageScenes';

function FeedPageCard({ page, contentId, onOpen }: {
  readonly page: IFeedPinnedPage;
  readonly contentId: string;
  readonly onOpen: (doc: IOpenDoc) => void;
}): ReactElement {
  const stagePage = useMemo(() => ({
    kind: page.kind,
    name: page.name,
    draftId: page.draftId,
    edits: page.stepEditCount,
  }), [page.kind, page.name, page.draftId, page.stepEditCount]);
  const pattern = useStagePattern(contentId, stagePage);
  const entity = page.kind === 'prefabs' ? `prefab.${page.name}` : page.name;
  const src = typeof pattern === 'string'
    ? (page.draftId ? previewOpenHref(`${entity}.${page.draftId}`, pattern) : pattern)
    : null;

  return (
    <article className="assistant__inline-card"
             data-test-id="assistant-feed-card"
             data-pinned-step={page.stepId}
             data-pinned-page={page.name}
             data-pinned-draft={page.draftId ?? 'published'}
             data-pinned-rev={page.revision ?? undefined}>
      <div className="assistant__inline-bar">
        <span className="assistant__inline-title">
          {page.kind === 'prefabs' ? `prefab ${page.name}` : (typeof pattern === 'string' ? pattern : page.name)}
        </span>
        <span className={`stage__badge${page.draftId ? '' : ' stage__badge--live'}`}>{page.label}</span>
        <div className="assistant__inline-actions">
          <button type="button"
                  className="stage__action"
                  data-test-id="assistant-feed-open-editor"
                  onClick={() => onOpen({
                    kind: page.kind,
                    page: page.name,
                    ...(page.draftId ? { draftId: page.draftId } : page.revision !== null ? { revision: page.revision } : {}),
                  })}>
            Open in editor
          </button>
          {page.hasNewer ? (
            <button type="button"
                    className="stage__action"
                    data-test-id="assistant-feed-open-latest"
                    onClick={() => onOpen({ kind: page.kind, page: page.name })}>
              Open latest
            </button>
          ) : null}
        </div>
      </div>
      <div className="assistant__inline-frame">
        {src ? (
          <StageFrame src={src}
                      version={page.stepEditCount}
                      title={`Preview of ${page.name} (${page.label})`} />
        ) : pattern === undefined ? (
          <div className="stage__loading"><span className="assistant__spinner" /></div>
        ) : (
          <p className="stage__note">This snapshot cannot be previewed inline — open it in the editor.</p>
        )}
      </div>
    </article>
  );
}

function FeedCodeCard({ code }: { readonly code: IFeedPinnedCode }): ReactElement {
  const href = lookOpenHref('/', code.override);
  return (
    <article className="assistant__inline-card"
             data-test-id="assistant-feed-code-card"
             data-pinned-step={code.stepId}>
      <div className="assistant__inline-bar">
        <span className="assistant__inline-title">Draft blocks preview</span>
        <span className="stage__badge">{`${code.files.length || 1} file(s)`}</span>
        <a className="stage__action"
           href={href}
           target="_blank"
           rel="noreferrer">Open preview</a>
      </div>
      <div className="assistant__inline-frame">
        <StageFrame src={href}
                    version={0}
                    title="Preview with draft blocks" />
      </div>
    </article>
  );
}

export function AssistantFeedStepCards({ card, contentId, working, onOpen, onPick }: {
  readonly card: IFeedStepCard;
  readonly contentId: string;
  readonly working: boolean;
  readonly onOpen: (doc: IOpenDoc) => void;
  readonly onPick: (text: string) => void;
}): ReactElement {
  return (
    <div className="assistant__inline-cards">
      {card.options ? (
        <div className="assistant__inline-options"
             data-test-id="assistant-feed-options">
          <OptionsScene options={card.options}
                        contentId={contentId}
                        working={working}
                        onPick={onPick} />
        </div>
      ) : null}
      {card.page ? (
        <FeedPageCard page={card.page}
                      contentId={contentId}
                      onOpen={onOpen} />
      ) : null}
      {card.code ? <FeedCodeCard code={card.code} /> : null}
    </div>
  );
}
