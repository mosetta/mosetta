// Shared types and prop-editing codec for the docs `liveExample` tile.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export type TExampleTab = 'preview' | 'props' | 'code';
export type TPropFieldKind = 'string' | 'number' | 'boolean';

export interface IPropFieldDescriptor {
  readonly key: string;
  readonly kind: TPropFieldKind;
  readonly value: string | number | boolean;
}

export interface ILiveExampleSettings {
  readonly title: string;
  readonly caption: string;
  readonly tileAddress: string;
  readonly targetReference: string;
  readonly initialPropsJson: string;
  readonly code: string;
  readonly styles?: TStyles;
}

export const LIVE_EXAMPLE_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Live example frame' },
];

export const LIVE_EXAMPLE_DEFAULTS: ILiveExampleSettings = {
  title: 'Live Tile Preview',
  caption: 'Edit props in the Live Props tab to re-render the embedded Mosetta tile immediately.',
  tileAddress: '@mosetta/docs/demoCard',
  targetReference: '',
  initialPropsJson: '{}',
  code: '',
};

/** Pure helper for parsing, inspecting, updating, and formatting live tile preview props. */
export class LiveExamplePropsCodec {
  static parseProps(raw: unknown): { readonly props: Record<string, unknown>; readonly error: string | null } {
    if (typeof raw !== 'string' || !raw.trim()) return { props: {}, error: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { props: {}, error: 'Props must be a JSON object.' };
      }
      return { props: parsed as Record<string, unknown>, error: null };
    } catch (err) {
      // fallback: invalid user-edited JSON returns a structured validation error for the inspector UI
      return { props: {}, error: err instanceof Error ? err.message : 'Invalid JSON' };
    }
  }

  static describeFields(props: Record<string, unknown>): readonly IPropFieldDescriptor[] {
    const out: IPropFieldDescriptor[] = [];
    for (const [key, value] of Object.entries(props)) {
      if (typeof value === 'string') out.push({ key, kind: 'string', value });
      else if (typeof value === 'number' && Number.isFinite(value)) out.push({ key, kind: 'number', value });
      else if (typeof value === 'boolean') out.push({ key, kind: 'boolean', value });
    }
    return out;
  }

  static updateField(props: Record<string, unknown>, key: string, value: string | number | boolean): Record<string, unknown> {
    return { ...props, [key]: value };
  }

  static formatCodeSnippet(input: {
    readonly tileAddress: string;
    readonly targetReference: string;
    readonly props: Record<string, unknown>;
    readonly customCode: string;
  }): string {
    const trimmed = input.customCode.trim();
    if (trimmed) return trimmed;
    const reference = input.targetReference.trim() || LiveExamplePropsCodec.fallbackReference(input.tileAddress);
    return JSON.stringify({ id: 'example-node', reference, settings: input.props, children: [] }, null, 2);
  }

  private static fallbackReference(tileAddress: string): string {
    const parts = tileAddress.trim().split('/').filter(Boolean);
    if (parts[0]?.startsWith('@') && parts.length >= 3) {
      return `${parts[0]}/${parts[1]}@0.0.1/${parts.slice(2).join('/')}`;
    }
    const pkg = parts[0] || '@mosetta/docs';
    const tile = parts.slice(1).join('/') || 'tile';
    return `${pkg}@0.0.1/${tile}`;
  }
}
