// The assistant's STAGE (ADR-0084): the room beside the conversation where its work shows.
import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type { IChatState } from './assistantChat';
import { AssistantStageModel } from './assistantStage';
import type { IStage, TSceneKind } from './assistantStage';
import { CodeScene, LookScene, OptionsScene, PageScene, PicturesScene, StageFrame, useStagePattern } from './assistantStageScenes';
import type { IOpenDoc } from './workbenchAddress';

const SCENE_LABEL: Record<TSceneKind, string> = {
  options: 'Options',
  page: 'Page',
  code: 'Code',
  look: 'Screenshots',
  pictures: 'Pictures',
};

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

function StageSceneBody({ shown, stage, pattern, contentId, working, onOpen, onPick }: {
  shown: TSceneKind | null;
  stage: IStage;
  pattern: string | null | undefined;
  contentId: string;
  working: boolean;
  onOpen: (doc: IOpenDoc) => void;
  onPick: (text: string) => void;
}): ReactElement {
  if (shown === 'options' && stage.options) {
    return <OptionsScene options={stage.options}
                         contentId={contentId}
                         working={working}
                         onPick={onPick} />;
  }
  if (shown === 'page' && stage.page) {
    return <PageScene page={stage.page}
                      pattern={pattern}
                      onOpen={onOpen} />;
  }
  if (shown === 'code' && stage.code) {
    return <CodeScene code={stage.code}
                      pattern={pattern ?? null} />;
  }
  if (shown === 'look') return <LookScene stage={stage} />;
  if (shown === 'pictures') return <PicturesScene stage={stage} />;
  return (
    <div className="stage__browser">
      <div className="stage__bar">
        <span className="stage__address">/</span>
        <span className="stage__badge stage__badge--live">published</span>
      </div>
      <StageFrame src="/"
                  version={0}
                  title="The site's home page" />
    </div>
  );
}

export function AssistantStage({ chat, working, contentId, onOpen, onPick }: IAssistantStageProps): ReactElement {
  const stage = useMemo(() => AssistantStageModel.fromItems(chat.items, chat.live ?? null), [chat.items, chat.live]);
  const scenes = AssistantStageModel.scenesOf(stage);
  const [picked, setPicked] = useState<TSceneKind | null>(null);
  useEffect(() => {
    if (working) setPicked(null);
  }, [working]);
  const shown = picked && scenes.includes(picked)
    ? picked
    : stage.latest && scenes.includes(stage.latest) ? stage.latest : scenes[0] ?? null;
  const pattern = useStagePattern(contentId, stage.page);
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
        <StageSceneBody shown={shown}
                        stage={stage}
                        pattern={pattern}
                        contentId={contentId}
                        working={working}
                        onOpen={onOpen}
                        onPick={onPick} />
      </div>
    </section>
  );
}
