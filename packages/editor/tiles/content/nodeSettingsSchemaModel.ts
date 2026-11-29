// JSON Schema property model for auto-generated fallback settings forms.

export type TSchemaFieldKind = 'color' | 'enum' | 'number' | 'boolean' | 'string';

export interface ISchemaField {
  readonly key: string;
  readonly label: string;
  readonly kind: TSchemaFieldKind;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly fallback?: unknown;
  readonly description?: string;
}

interface ISchemaProp {
  readonly type?: string;
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly default?: unknown;
  readonly description?: string;
}

export const COLOR_SWATCHES = ['#d8b47c', '#537eff', '#24bfa8', '#d96452', '#9a72e6', '#8f6327'] as const;

/** Parses JSON Schema properties into typed descriptors for the generic settings form. */
export class SchemaFieldsModel {
  static isHexColor(value: unknown): value is string {
    return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
  }

  static fieldsOf(schema: unknown): readonly ISchemaField[] {
    if (!schema || typeof schema !== 'object') return [];
    const props = (schema as { readonly properties?: Record<string, ISchemaProp> }).properties;
    if (!props || typeof props !== 'object') return [];
    const out: ISchemaField[] = [];
    for (const [key, prop] of Object.entries(props)) {
      const field = SchemaFieldsModel.fieldOf(key, prop);
      if (field) out.push(field);
    }
    return out;
  }

  private static numberField(base: Omit<ISchemaField, 'kind'>, prop: ISchemaProp): ISchemaField {
    const min = typeof prop.minimum === 'number' ? prop.minimum : 0;
    const max = typeof prop.maximum === 'number' ? prop.maximum : 100;
    const step = prop.type === 'integer' ? 1 : (max - min <= 5 ? 0.1 : 1);
    return { ...base, kind: 'number', min, max, step };
  }

  private static fieldOf(key: string, prop: ISchemaProp | undefined): ISchemaField | null {
    if (!prop || typeof prop !== 'object') return null;
    const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
    const base = { key, label, fallback: prop.default, ...(prop.description ? { description: prop.description } : {}) };
    if (Array.isArray(prop.enum) && prop.enum.length > 0 && prop.enum.every((v) => typeof v === 'string')) {
      return { ...base, kind: 'enum', options: prop.enum };
    }
    if (prop.type === 'boolean') return { ...base, kind: 'boolean' };
    if (prop.type === 'number' || prop.type === 'integer') return SchemaFieldsModel.numberField(base, prop);
    if (prop.type === 'string') {
      const looksLikeColor = /color$/i.test(key) || SchemaFieldsModel.isHexColor(prop.default);
      return { ...base, kind: looksLikeColor ? 'color' : 'string' };
    }
    return null;
  }
}
