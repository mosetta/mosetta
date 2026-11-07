// The assistant's STAGE (ADR-0084): the room beside the conversation where its work shows — the
// draft it changes as a live page, the code it writes and a page with the blocks it built, the
// screenshots it took, the pictures it copied in. What to show is read off the conversation
// (assistantStage.ts); the stage follows the newest, and a scene the person picks stays until the
// next turn begins. A page shown again after a change fades in once loaded — never a blank frame.
import { useEffect, useMemo, useRef, useState } from 'react';
import { lookOpenHref, previewOpenHref } from '@mosetta/content/preview';
import { PREFAB_CANVAS_PATTERN } from '@mosetta/content';
import { pickMessage } from './assistantChat';
import type { IChatState, IStepOption } from './assistantChat';
import { scenesOf, stageOf } from './assistantStage';
import type { IStage, IStageCode, IStageOptions, IStagePage, TSceneKind } from './assistantStage';
import type { IOpenDoc } from './workbenchAddress';

const SCENE_LABEL: Record<TSceneKind, string> = {
  options: 'Options',
  page: 'Page',
  code: 'Code',
  look: 'Screenshots',
  pictures: 'Pictures',
};

/** a page in a frame: a new address (or a new look at the same one) fades in over the old once it has loaded */
function Frame({ src, version, title }: { src: string; version: number; title: string }) {
  const [frames, setFrames] = useState<{ id: number; src: string; version: number; loaded: boolean }[]>([{ id: 0, src, version, loaded: false }]);
  useEffect(() => {
    setFrames((held) => {
      const last = held[held.length - 1];
      if (last.src === src && last.version === version) return held;
      // the one shown stays until the new one has loaded; one waiting is replaced
      const shown = held.filter((frame) => frame.loaded).slice(-1);
      return [...shown, { id: last.id + 1, src, version, loaded: false }];
    });
  }, [src, version]);
  const loaded = (id: number): void => setFrames((held) => {
    const at = held.findIndex((frame) => frame.id === id);
    return at < 0 ? held : held.slice(at).map((frame) => (frame.id === id ? { ...frame, loaded: true } : frame));
  });
  return (
    <div className="stage__frames">
      {frames.map((frame) => (
        <iframe key={frame.id}
                className={`stage__frame${frame.loaded ? ' stage__frame--shown' : ''}`}
                data-test-id="assistant-stage-frame"
                title={title}
                src={frame.src}
                onLoad={() => loaded(frame.id)} />
      ))}
      {frames.every((frame) => !frame.loaded) ? <div className="stage__loading"><span className="assistant__spinner" /></div> : null}
    </div>
  );
}

/** the route a page (or its draft) is seen under, read from the site's list of pages; null — none to show */
function usePattern(contentId: string, page: IStagePage | null): string | null | undefined {
  const [pattern, setPattern] = useState<string | null | undefined>(undefined);
  const kind = page?.kind;
  const name = page?.name;
  const draftId = page?.draftId ?? null;
  const edits = page?.edits ?? 0;
  useEffect(() => {
    if (!kind || !name) return undefined;
    if (kind === 'prefabs') {
      setPattern(PREFAB_CANVAS_PATTERN);
      return undefined;
    }
    let alive = true;
    void fetch(`/api/server-action/${contentId}/listPages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ kind }),
    })
      .then((res) => res.json())
      .then((body: { ok?: boolean; pages?: { name: string; livePattern: string | null; drafts: { id: string; pattern: string | null }[] }[] }) => {
        if (!alive) return;
        const entry = body.pages?.find((p) => p.name === name);
        const found = draftId ? entry?.drafts.find((d) => d.id === draftId)?.pattern : entry?.livePattern;
        setPattern(found ?? null);
      })
      .catch(() => alive && setPattern(null));
    return () => {
      alive = false;
    };
  }, [contentId, kind, name, draftId, edits]);
  return page ? pattern : null;
}

// an option is seen as a desktop would show it, shrunk to its card
const DESKTOP_WIDTH = 1280;
const DESKTOP_HEIGHT = 900;

/** a page at a desktop's width, scaled down to the box it is given */
function ScaledFrame({ src, title }: { src: string; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.25);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const at = box.current;
    if (!at || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setScale(entry.contentRect.width / DESKTOP_WIDTH));
    observer.observe(at);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={box}
         className="stage__scaled"
         style={{ height: `${Math.round(DESKTOP_HEIGHT * scale)}px` }}>
      <iframe className={`stage__scaled-frame${loaded ? ' stage__frame--shown' : ''}`}
              title={title}
              src={src}
              loading="lazy"
              tabIndex={-1}
              style={{ width: `${DESKTOP_WIDTH}px`, height: `${DESKTOP_HEIGHT}px`, transform: `scale(${scale})` }}
              onLoad={() => setLoaded(true)} />
      {loaded ? null : <div className="stage__loading"><span className="assistant__spinner" /></div>}
    </div>
  );
}

/** one option: a look at its draft, what sets it apart, the button that picks it */
function OptionCard({ option, at, contentId, state, onPick }: { option: IStepOption; at: number; contentId: string; state: 'open' | 'picked' | 'passed' | 'busy'; onPick: () => void }) {
  const page = useMemo(() => ({ kind: option.doc.kind, name: option.doc.name, draftId: option.doc.draftId, edits: 0 }), [option.doc]);
  const pattern = usePattern(contentId, page);
  const entity = option.doc.kind === 'prefabs' ? `prefab.${option.doc.name}` : option.doc.name;
  return (
    <article className={`stage__option stage__option--${state}`}
             data-test-id="assistant-option"
             data-state={state}>
      {typeof pattern === 'string' ? <ScaledFrame src={previewOpenHref(`${entity}.${option.doc.draftId}`, pattern)}
                                                  title={option.label} />
        : <div className="stage__scaled stage__scaled--empty">{pattern === null ? 'Cannot be shown here' : <span className="assistant__spinner" />}</div>}
      <div className="stage__option-words">
        <span className="stage__option-label">
          <span className="stage__option-number">{at + 1}</span>
          {option.label}
        </span>
        {option.note ? <span className="stage__option-note">{option.note}</span> : null}
      </div>
      {state === 'picked' ? <span className="stage__option-picked">Picked</span> : (
        <button type="button"
                className="stage__option-pick"
                data-test-id="assistant-option-pick"
                disabled={state !== 'open'}
                onClick={onPick}>Take this one</button>
      )}
    </article>
  );
}

function OptionsScene({ options, contentId, working, onPick }: { options: IStageOptions; contentId: string; working: boolean; onPick: (text: string) => void }) {
  return (
    <div className="stage__options"
         data-test-id="assistant-stage-options">
      <h2 className="stage__options-question">{options.question}</h2>
      <div className="stage__options-grid">
        {options.items.map((option, at) => (
          <OptionCard key={`${option.doc.name}.${option.doc.draftId}`}
                      option={option}
                      at={at}
                      contentId={contentId}
                      state={options.picked === at ? 'picked' : options.picked !== null ? 'passed' : working ? 'busy' : 'open'}
                      onPick={() => onPick(pickMessage(at, option.label))} />
        ))}
      </div>
    </div>
  );
}

/** an address as a person reads it in a bar: a route with its parameters left as they are */
const shownPath = (pattern: string): string => pattern || '/';

function PageScene({ page, pattern, onOpen }: { page: IStagePage; pattern: string | null | undefined; onOpen: (doc: IOpenDoc) => void }) {
  if (pattern === undefined) return <div className="stage__loading"><span className="assistant__spinner" /></div>;
  if (pattern === null) return <p className="stage__note">This page cannot be shown here — open it in the editor.</p>;
  const entity = page.kind === 'prefabs' ? `prefab.${page.name}` : page.name;
  // a draft through the host's preview door (the key made for this editor); the page as published, as it is
  const src = page.draftId ? previewOpenHref(`${entity}.${page.draftId}`, pattern) : pattern;
  return (
    <div className="stage__browser">
      <div className="stage__bar">
        <span className="stage__address">{page.kind === 'prefabs' ? `prefab ${page.name}` : shownPath(pattern)}</span>
        <span className={`stage__badge${page.draftId ? '' : ' stage__badge--live'}`}>{page.draftId ? 'draft' : 'published'}</span>
        <button type="button"
                className="stage__action"
                data-test-id="assistant-stage-open"
                onClick={() => onOpen({ kind: page.kind, page: page.name, ...(page.draftId ? { draftId: page.draftId } : {}) })}>Open in the editor</button>
      </div>
      <Frame src={src}
             version={page.edits}
             title={`The page ${page.name}`} />
    </div>
  );
}

/** a number of characters as a person reads it */
const charsOf = (n: number): string => (n < 1000 ? `${n}` : `${Math.round(n / 1000)}k`);

function CodeScene({ code, pattern }: { code: IStageCode; pattern: string | null }) {
  const path = pattern && !pattern.includes('{') ? pattern : '/';
  return (
    <div className="stage__code">
      <div className="stage__files"
           data-test-id="assistant-stage-files">
        <div className="stage__files-title">The site&apos;s blocks</div>
        {code.writing !== null ? (
          <div className="stage__writing">
            <span className="assistant__spinner" />
            <span>Writing — {charsOf(code.writing)} characters so far</span>
          </div>
        ) : null}
        {code.files.map((file) => <div key={file}
                                       className="stage__file"
                                       title={file}>{file}</div>)}
        {!code.files.length && code.writing === null ? <p className="stage__note">Reading the code…</p> : null}
      </div>
      {code.override !== null ? (
        <div className="stage__browser">
          <div className="stage__bar">
            <span className="stage__address">{path}</span>
            <span className="stage__badge">with the new blocks</span>
            <a className="stage__action"
               href={lookOpenHref(path, code.override)}
               target="_blank"
               rel="noreferrer">Open</a>
          </div>
          <Frame src={lookOpenHref(path, code.override)}
                 version={0}
                 title="The page with the new blocks" />
        </div>
      ) : (
        <div className="stage__placeholder">The page with the new blocks shows here once they are built.</div>
      )}
    </div>
  );
}

function LookScene({ stage }: { stage: IStage }) {
  return (
    <div className={`stage__look${stage.look.length > 1 ? ' stage__look--pair' : ''}`}
         data-test-id="assistant-stage-look">
      {stage.look.map((picture) => (
        <figure key={picture.url}>
          <a href={picture.url}
             target="_blank"
             rel="noreferrer">
            <img src={picture.url}
                 alt={picture.caption} />
          </a>
          <figcaption>{picture.caption}</figcaption>
        </figure>
      ))}
    </div>
  );
}

function PicturesScene({ stage }: { stage: IStage }) {
  return (
    <div className="stage__gallery"
         data-test-id="assistant-stage-pictures">
      {stage.pictures.map((url) => (
        <a key={url}
           href={url}
           target="_blank"
           rel="noreferrer">
          <img src={url}
               alt=""
               loading="lazy" />
        </a>
      ))}
    </div>
  );
}

export interface IAssistantStageProps {
  readonly chat: IChatState;
  readonly working: boolean;
  /** the editor's content module — where the stage reads a page's route */
  readonly contentId: string;
  /** a draft or a page opened in the editor */
  readonly onOpen: (doc: IOpenDoc) => void;
  /** the person's pick of an option, sent as their message */
  readonly onPick: (text: string) => void;
}

export function AssistantStage({ chat, working, contentId, onOpen, onPick }: IAssistantStageProps) {
  const stage = useMemo(() => stageOf(chat.items, chat.live ?? null), [chat.items, chat.live]);
  const scenes = scenesOf(stage);
  const [picked, setPicked] = useState<TSceneKind | null>(null);
  // a new turn: the stage follows the work again
  useEffect(() => {
    if (working) setPicked(null);
  }, [working]);
  const shown = picked && scenes.includes(picked) ? picked
    : stage.latest && scenes.includes(stage.latest) ? stage.latest : scenes[0] ?? null;
  const pattern = usePattern(contentId, stage.page);
  return (
    <section className="stage"
             data-test-id="assistant-stage"
             data-scene={shown ?? 'site'}>
      <div className="stage__head">
        {scenes.length ? scenes.map((scene) => (
          <button key={scene}
                  type="button"
                  className={`stage__tab${scene === shown ? ' stage__tab--on' : ''}`}
                  data-test-id="assistant-stage-tab"
                  data-scene={scene}
                  aria-pressed={scene === shown}
                  onClick={() => setPicked(scene)}>
            {SCENE_LABEL[scene]}
            {scene === 'pictures' ? <span className="stage__count">{stage.pictures.length}</span> : null}
          </button>
        )) : <span className="stage__hint">Your site as it is now — what the assistant works on shows here</span>}
        {picked && working ? (
          <button type="button"
                  className="stage__follow"
                  onClick={() => setPicked(null)}>Follow the work</button>
        ) : null}
      </div>
      <div className="stage__body">
        {shown === 'options' && stage.options ? <OptionsScene options={stage.options}
                                                              contentId={contentId}
                                                              working={working}
                                                              onPick={onPick} />
          : shown === 'page' && stage.page ? <PageScene page={stage.page}
                                                        pattern={pattern}
                                                        onOpen={onOpen} />
            : shown === 'code' && stage.code ? <CodeScene code={stage.code}
                                                          pattern={pattern ?? null} />
              : shown === 'look' ? <LookScene stage={stage} />
                : shown === 'pictures' ? <PicturesScene stage={stage} />
                  : (
                    <div className="stage__browser">
                      <div className="stage__bar">
                        <span className="stage__address">/</span>
                        <span className="stage__badge stage__badge--live">published</span>
                      </div>
                      <Frame src="/"
                             version={0}
                             title="The site's home page" />
                    </div>
                  )}
      </div>
    </section>
  );
}
