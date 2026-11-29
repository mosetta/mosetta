// The assistant's STAGE as data (ADR-0084): what the room beside the conversation can show, read
// off the conversation itself — the model never steers it.
import { Errors } from '@mosetta/core';
import { AssistantChatModel } from './assistantChat';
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

type TToolItem = Extract<TChatItem, { kind: 'tool' }>;

interface IStageAccumulator {
  page: IStagePage | null;
  files: string[];
  override: string | null;
  coded: boolean;
  look: readonly IPicture[];
  pictures: string[];
  options: IStageOptions | null;
  latest: TSceneKind | null;
}

const sameDoc = (a: IStepDoc, b: IStagePage): boolean => a.kind === b.kind && a.name === b.name && (a.draftId ?? null) === b.draftId;
const CODE_STEP_NAMES = new Set(['check_code', 'build_draft', 'release_code']);

function nextPageOfTool(was: IStagePage | null, item: TToolItem, doc: IStepDoc): IStagePage | null {
  const edits = was ? was.edits : 0;
  if (item.name === 'publish_page') {
    return item.status === 'ok' ? { kind: doc.kind, name: doc.name, draftId: null, edits: edits + 1 } : was;
  }
  if (item.name === 'discard_draft') {
    return item.status === 'ok' && was && sameDoc(doc, was) ? { kind: was.kind, name: was.name, draftId: null, edits: edits + 1 } : was;
  }
  if (!doc.draftId) return was;
  const same = was !== null && sameDoc(doc, was);
  return { kind: doc.kind, name: doc.name, draftId: doc.draftId, edits: (same ? edits : 0) + (item.status === 'ok' ? 1 : 0) };
}

function applyToolItem(acc: IStageAccumulator, item: TToolItem): void {
  if (item.options) {
    acc.options = { ...item.options, picked: null };
    acc.latest = 'options';
  }
  if (item.doc) {
    acc.page = nextPageOfTool(acc.page, item, item.doc);
    acc.latest = 'page';
  }
  if (item.files) {
    acc.files = [...item.files, ...acc.files.filter((file) => !item.files!.includes(file))];
    acc.coded = true;
    acc.latest = 'code';
  }
  if (CODE_STEP_NAMES.has(item.name)) {
    acc.coded = true;
    acc.latest = 'code';
  }
  if (item.override) acc.override = item.override;
  if (item.pictures?.length) {
    acc.look = item.pictures;
    acc.latest = 'look';
  }
  if (item.media) {
    acc.pictures.push(item.media);
    acc.latest = 'pictures';
  }
}

function applyUserPick(acc: IStageAccumulator, text: string): void {
  if (!acc.options || acc.options.picked !== null) return;
  const picked = AssistantChatModel.pickOf(text);
  if (picked !== null && picked < acc.options.items.length) acc.options = { ...acc.options, picked };
}

function applyLiveState(acc: IStageAccumulator, live: TChatLive | null): number | null {
  const writingCode = live?.kind === 'writing' && live.name === 'edit_code' ? live.chars : null;
  if (writingCode !== null) {
    acc.coded = true;
    acc.latest = 'code';
  }
  if (live?.kind === 'writing' && acc.page && (live.name === 'edit_draft' || live.name === 'create_page')) acc.latest = 'page';
  return writingCode;
}

/** Derives the assistant stage scenes and active focus purely from conversation items and live state. */
export class AssistantStageModel {
  static fromItems(items: readonly TChatItem[], live: TChatLive | null = null): IStage {
    const acc: IStageAccumulator = { page: null, files: [], override: null, coded: false, look: [], pictures: [], options: null, latest: null };
    for (const item of items) {
      if (item.kind === 'user') applyUserPick(acc, item.text);
      else if (item.kind === 'tool' && item.status !== 'failed') applyToolItem(acc, item);
    }
    const writingCode = applyLiveState(acc, live);
    return {
      page: acc.page,
      code: acc.coded ? { files: acc.files, writing: writingCode, override: acc.override } : null,
      look: acc.look,
      pictures: acc.pictures,
      options: acc.options,
      latest: acc.latest,
    };
  }

  /** Returns the ordered scenes that currently have content to display. */
  static scenesOf(stage: IStage): TSceneKind[] {
    return SCENE_ORDER.filter((kind) => {
      switch (kind) {
        case 'options': return stage.options !== null;
        case 'page': return stage.page !== null;
        case 'code': return stage.code !== null;
        case 'look': return stage.look.length > 0;
        case 'pictures': return stage.pictures.length > 0;
        default: return Errors.assertNever(kind);
      }
    });
  }
}

/** @deprecated Use AssistantStageModel.fromItems(...) instead. */
export function stageOf(items: readonly TChatItem[], live: TChatLive | null = null): IStage {
  return AssistantStageModel.fromItems(items, live);
}

/** @deprecated Use AssistantStageModel.scenesOf(...) instead. */
export function scenesOf(stage: IStage): TSceneKind[] {
  return AssistantStageModel.scenesOf(stage);
}
