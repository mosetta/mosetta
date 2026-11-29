// SSE block parsing and tool-argument/result metadata extraction for AssistantChatModel.
import type { TContentKind } from '@mosetta/content';
import type { IStepOption, IStepShown, TChatEvent } from './assistantChat';
import type { TToolItem } from './assistantChatLabels';

const DOC_STEPS = new Set(['create_page', 'create_draft', 'edit_draft', 'save_draft', 'publish_page', 'discard_draft']);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function answeredField(result: string, field: string): string | null {
  const found = new RegExp(`"${field}":\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(result)?.[1];
  if (!found) return null;
  try {
    return JSON.parse(found) as string;
  } catch {
    // fallback: truncated tool result snippet could not be parsed as JSON string
    return null;
  }
}

function parseOptionsArg(args: Record<string, unknown>): IStepShown {
  if (typeof args.question !== 'string' || !Array.isArray(args.options)) return {};
  const items = args.options.flatMap((raw): IStepOption[] => {
    const o = isObject(raw) ? raw : {};
    if (typeof o.label !== 'string' || typeof o.name !== 'string' || typeof o.draftId !== 'string') return [];
    return [{
      label: o.label,
      ...(typeof o.note === 'string' ? { note: o.note } : {}),
      doc: { kind: o.kind === 'prefabs' ? 'prefabs' : 'pages', name: o.name, draftId: o.draftId },
    }];
  });
  return items.length ? { options: { question: args.question, items } } : {};
}

function parseEditCodePaths(args: Record<string, unknown>): IStepShown {
  const paths = [
    ...(Array.isArray(args.edits) ? args.edits.map((edit) => (isObject(edit) ? edit.path : null)) : []),
    ...(isObject(args.write) ? Object.keys(args.write) : []),
    ...(Array.isArray(args.remove) ? args.remove as unknown[] : []),
  ].filter((path): path is string => typeof path === 'string');
  return paths.length ? { files: [...new Set(paths)] } : {};
}

/** Decodes SSE event blocks and extracts stage-visible metadata from tool calls and answers. */
export class AssistantChatCodec {
  static shownOfCall(name: string, args: unknown): IStepShown {
    const a = isObject(args) ? args : {};
    if (DOC_STEPS.has(name) && typeof a.name === 'string') {
      const kind: TContentKind = name !== 'create_page' && a.kind === 'prefabs' ? 'prefabs' : 'pages';
      return { doc: { kind, name: a.name, ...(typeof a.draftId === 'string' ? { draftId: a.draftId } : {}) } };
    }
    if (name === 'show_options') return parseOptionsArg(a);
    if (name === 'edit_code') return parseEditCodePaths(a);
    return {};
  }

  static shownOfAnswer(item: TToolItem, result: string): IStepShown {
    if ((item.name === 'create_draft' || item.name === 'create_page') && item.doc && !item.doc.draftId) {
      const draftId = answeredField(result, 'draftId');
      return draftId ? { doc: { ...item.doc, draftId } } : {};
    }
    if (item.name === 'upload_media_from_url' || item.name === 'media_upload_url') {
      const url = answeredField(result, 'url');
      return url && /^https?:\/\//.test(url) ? { media: url } : {};
    }
    if (item.name === 'build_draft') {
      const override = answeredField(result, 'override');
      return override ? { override } : {};
    }
    return {};
  }

  static parseSseBlock(block: string): TChatEvent | null {
    const lines = block.split('\n');
    const named = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() ?? null;
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
    if (named === 'end') return null;
    if (named === 'error') {
      let said: { message?: unknown } | null = null;
      try {
        said = JSON.parse(data) as { message?: unknown };
      } catch {
        // fallback: non-JSON error frame uses default interruption message
      }
      return { type: 'error', message: typeof said?.message === 'string' ? said.message : 'the assistant broke off' };
    }
    if (!data) return null;
    try {
      return JSON.parse(data) as TChatEvent;
    } catch {
      // fallback: ignore non-JSON heartbeat or keep-alive SSE data frames
      return null;
    }
  }
}
