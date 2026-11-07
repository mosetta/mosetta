// The assistant's STAGE as data (ADR-0084): what the room beside the conversation can show, read
// off the conversation itself — the model never steers it. Each step that acted on something
// visible leaves it here: the draft it changed, the screenshots it took, the pictures it copied in,
// the code it wrote and the draft build of it. `latest` is the scene the newest such step belongs
// to — the stage follows it unless the person picked another.
import { pickOf } from './assistantChat';
import type { IPicture, IStepDoc, IStepOptions, TChatItem, TChatLive } from './assistantChat';

export type TSceneKind = 'options' | 'page' | 'code' | 'look' | 'pictures';

/** the scenes in the order the stage offers them */
export const SCENE_ORDER: readonly TSceneKind[] = ['options', 'page', 'code', 'look', 'pictures'];

export interface IStageOptions extends IStepOptions {
  /** the option the person picked; null — not yet */
  readonly picked: number | null;
}

export interface IStagePage {
  readonly kind: IStepDoc['kind'];
  readonly name: string;
  /** the draft shown; null — the page as published (a draft published, or none named) */
  readonly draftId: string | null;
  /** how many changes landed on it in this conversation — a new one means a new look */
  readonly edits: number;
}

export interface IStageCode {
  /** the files written, changed or removed, the latest first */
  readonly files: readonly string[];
  /** how much of a code change is being written right now, in characters; null — none */
  readonly writing: number | null;
  /** the rules of the newest draft build — a look at a page with its blocks; null — none built */
  readonly override: string | null;
}

export interface IStage {
  readonly page: IStagePage | null;
  readonly code: IStageCode | null;
  /** the newest screenshots */
  readonly look: readonly IPicture[];
  /** every picture copied in, in order */
  readonly pictures: readonly string[];
  /** the newest options shown, and the person's pick of them */
  readonly options: IStageOptions | null;
  readonly latest: TSceneKind | null;
}

const sameDoc = (a: IStepDoc, b: IStagePage): boolean => a.kind === b.kind && a.name === b.name && (a.draftId ?? null) === b.draftId;

export function stageOf(items: readonly TChatItem[], live: TChatLive | null = null): IStage {
  let page: IStagePage | null = null;
  // the page as the steps so far left it — read through a function, its type is what it is declared
  const pageNow = (): IStagePage | null => page;
  let files: string[] = [];
  let override: string | null = null;
  let coded = false;
  let look: readonly IPicture[] = [];
  const pictures: string[] = [];
  let options: IStageOptions | null = null;
  const optionsNow = (): IStageOptions | null => options;
  let latest: TSceneKind | null = null;
  for (const item of items) {
    // the person's pick of the options shown last
    const offered = optionsNow();
    if (item.kind === 'user' && offered && offered.picked === null) {
      const picked = pickOf(item.text);
      if (picked !== null && picked < offered.items.length) options = { question: offered.question, items: offered.items, picked };
      continue;
    }
    if (item.kind !== 'tool' || item.status === 'failed') continue;
    if (item.options) {
      options = { ...item.options, picked: null };
      latest = 'options';
    }
    if (item.doc) {
      const doc = item.doc;
      const was = pageNow();
      const edits: number = was ? was.edits : 0;
      if (item.name === 'publish_page') {
        if (item.status === 'ok') page = { kind: doc.kind, name: doc.name, draftId: null, edits: edits + 1 };
      } else if (item.name === 'discard_draft') {
        if (item.status === 'ok' && was && sameDoc(doc, was)) page = { kind: was.kind, name: was.name, draftId: null, edits: edits + 1 };
      } else if (doc.draftId) {
        const same: boolean = was !== null && sameDoc(doc, was);
        page = { kind: doc.kind, name: doc.name, draftId: doc.draftId, edits: (same ? edits : 0) + (item.status === 'ok' ? 1 : 0) };
      }
      latest = 'page';
    }
    if (item.files) {
      files = [...item.files, ...files.filter((file) => !item.files!.includes(file))];
      coded = true;
      latest = 'code';
    }
    if (item.name === 'check_code' || item.name === 'build_draft' || item.name === 'release_code') {
      coded = true;
      latest = 'code';
    }
    if (item.override) override = item.override;
    if (item.pictures?.length) {
      look = item.pictures;
      latest = 'look';
    }
    if (item.media) {
      pictures.push(item.media);
      latest = 'pictures';
    }
  }
  const writingCode = live?.kind === 'writing' && live.name === 'edit_code' ? live.chars : null;
  if (writingCode !== null) {
    coded = true;
    latest = 'code';
  }
  if (live?.kind === 'writing' && page && (live.name === 'edit_draft' || live.name === 'create_page')) latest = 'page';
  return {
    page,
    code: coded ? { files, writing: writingCode, override } : null,
    look,
    pictures,
    options,
    latest,
  };
}

/** the scenes there is something to show in */
export function scenesOf(stage: IStage): TSceneKind[] {
  return SCENE_ORDER.filter((kind) => (kind === 'options' ? stage.options !== null
    : kind === 'page' ? stage.page !== null
      : kind === 'code' ? stage.code !== null
        : kind === 'look' ? stage.look.length > 0
          : stage.pictures.length > 0));
}
