/**
 * @doc useStyler
 *
 * The runtime half of the styler: a block calls `useStyler()` once and spreads `part('<name>')`
 * on each element it lets authors restyle. The node's overrides (`settings.styles`, per part and
 * state — as it is, hovered, current, on a phone) become one stylesheet in the page's head,
 * written during render so the server ships it with the page, and rewritten when the settings
 * change in the editor. Declare the parts in the settings schema with `styles(PARTS)` so the
 * editor knows what to offer; colours and fonts come from the theme's variables unless a part
 * overrides them.
 */

/**
 * @example A block with two parts
 *
 * ```tsx
 * const styler = useStyler();
 * return (
 *   <section {...styler.part('root')} className="greeting">
 *     <h2 {...styler.part('title')}>{text}</h2>
 *   </section>
 * );
 * ```
 */

import { useRef } from 'react';
import { STYLE_ATTRIBUTE, STYLES_SETTING, stylePartKey, stylerCss } from '@mosetta/core/internal';
import { useNode, useRawSettings } from './NodeContext';
import { useAddToHead } from './useAddToHead';

// The runtime half of the STYLER (the vocabulary lives in @mosetta/core): a block calls it once
// and spreads `part('<name>')` on each element it lets users restyle. The node's overrides
// (`settings.styles`) become one stylesheet in the head — written during render, so the server
// ships it with the page, and rewritten when the settings change (a live edit in the editor).
//
//   const styler = useStyler();
//   return <a {...styler.part('root')} className="ui-button">{label}</a>;

export interface IStyler {
  /** the attribute that makes an element the named part of this block */
  part(name: string): Record<string, string>;
}

const headKey = (nodeId: string): string => `styler:${nodeId}`;

export function useStyler(): IStyler {
  const { id } = useNode();
  const settings = useRawSettings<Record<string, unknown>>();
  const addToHead = useAddToHead();
  const css = stylerCss(id, settings?.[STYLES_SETTING]);
  // once written, a stylesheet is kept current — cleared to empty, not left stale, when the
  // styles go; a node that never had any writes nothing
  const wrote = useRef(false);
  if (css || wrote.current) {
    addToHead(headKey(id), 'style', { 'data-mosetta-styler': id }, css);
    wrote.current = true;
  }
  return { part: (name) => ({ [STYLE_ATTRIBUTE]: stylePartKey(id, name) }) };
}
