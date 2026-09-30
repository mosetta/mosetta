import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';
export interface IVideoSettings {
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
  readonly src: string;
  /** the picture shown before playing */
  readonly poster: string;
  readonly controls: boolean;
  /** starts by itself — browsers allow that only muted, so autoplay mutes */
  readonly autoplay: boolean;
  readonly loop: boolean;
  readonly muted: boolean;
  readonly rounded: boolean;
}

/** the elements of the block its users may restyle */
export const VIDEO_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Video' },
];
