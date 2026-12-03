// Shared types for the `@mosetta/docs/diagram` architecture infographic tile with Lightbox zoom.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IDiagramSettings {
  readonly src: string;
  readonly alt: string;
  readonly title: string;
  readonly caption: string;
  readonly badge: string;
  readonly styles?: TStyles;
}

export const DIAGRAM_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Diagram frame' },
];

export const DIAGRAM_DEFAULTS: IDiagramSettings = {
  src: '',
  alt: 'Mosetta architecture diagram',
  title: 'Architecture Diagram',
  caption: 'Click the diagram to inspect it full screen.',
  badge: 'architecture',
};
