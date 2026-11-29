// An action's input schema (zod) as JSON Schema — what an assistant reads to call it as a tool and
// the workbench shows. Written against zod's own type tags, so a module carries no converter library.
import type { ZodTypeAny } from 'zod';

type TJson = Record<string, unknown>;

interface IZodDef {
  readonly typeName?: string;
  readonly description?: string;
  readonly [key: string]: unknown;
}

type TCheck = { kind: string; value?: unknown; regex?: RegExp; inclusive?: boolean };

const STRING_FORMATS: Readonly<Record<string, string>> = {
  email: 'email',
  url: 'uri',
  uuid: 'uuid',
  datetime: 'date-time',
};

const defOf = (schema: unknown): IZodDef => ((schema as { _def?: IZodDef } | null)?._def ?? {});
const checksOf = (def: IZodDef): TCheck[] => (Array.isArray(def.checks) ? def.checks as TCheck[] : []);

function isOptional(schema: unknown): boolean {
  const def = defOf(schema);
  if (def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault') return true;
  if (def.typeName === 'ZodEffects' || def.typeName === 'ZodBranded' || def.typeName === 'ZodReadonly') {
    return isOptional(def.schema ?? def.type ?? def.innerType);
  }
  return false;
}

/** Converts Zod schemas into JSON Schema objects without external dependencies. */
export class ZodJsonSchemaConverter {
  static convert(schema: ZodTypeAny | null | undefined): TJson {
    return schema ? ZodJsonSchemaConverter.convertNode(schema, 0) : {};
  }

  private static convertString(def: IZodDef): TJson {
    const json: TJson = { type: 'string' };
    for (const check of checksOf(def)) {
      if (check.kind === 'min') json.minLength = check.value;
      else if (check.kind === 'max') json.maxLength = check.value;
      else if (check.kind === 'length') json.minLength = json.maxLength = check.value;
      else if (check.kind === 'regex' && check.regex) json.pattern = check.regex.source;
      else if (STRING_FORMATS[check.kind]) json.format = STRING_FORMATS[check.kind];
    }
    return json;
  }

  private static convertNumber(def: IZodDef): TJson {
    const checks = checksOf(def);
    const json: TJson = { type: checks.some((c) => c.kind === 'int') ? 'integer' : 'number' };
    for (const check of checks) {
      if (check.kind === 'min') json[check.inclusive === false ? 'exclusiveMinimum' : 'minimum'] = check.value;
      else if (check.kind === 'max') json[check.inclusive === false ? 'exclusiveMaximum' : 'maximum'] = check.value;
    }
    return json;
  }

  private static convertArray(def: IZodDef, depth: number): TJson {
    const json: TJson = { type: 'array', items: ZodJsonSchemaConverter.convertNode(def.type, depth + 1) };
    const min = (def.minLength as { value?: number } | null)?.value;
    const max = (def.maxLength as { value?: number } | null)?.value;
    if (typeof min === 'number') json.minItems = min;
    if (typeof max === 'number') json.maxItems = max;
    return json;
  }

  private static convertObject(def: IZodDef, depth: number): TJson {
    const shape = typeof def.shape === 'function' ? (def.shape as () => Record<string, unknown>)() : {};
    const properties: TJson = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(shape)) {
      properties[key] = ZodJsonSchemaConverter.convertNode(value, depth + 1);
      if (!isOptional(value)) required.push(key);
    }
    const json: TJson = { type: 'object', properties };
    if (required.length) json.required = required;
    const rest = defOf(def.catchall).typeName;
    if (rest && rest !== 'ZodNever') json.additionalProperties = ZodJsonSchemaConverter.convertNode(def.catchall, depth + 1);
    else if (def.unknownKeys !== 'passthrough') json.additionalProperties = false;
    return json;
  }

  private static convertDefault(def: IZodDef, depth: number): TJson {
    const json = ZodJsonSchemaConverter.convertNode(def.innerType, depth + 1);
    try {
      return { ...json, default: (def.defaultValue as () => unknown)() };
    } catch {
      // fallback: dynamic default factory failed during static schema inspection
      return json;
    }
  }

  private static convertPrimitive(typeName: string, def: IZodDef): TJson | null {
    switch (typeName) {
      case 'ZodString': return ZodJsonSchemaConverter.convertString(def);
      case 'ZodNumber': return ZodJsonSchemaConverter.convertNumber(def);
      case 'ZodBigInt': return { type: 'integer' };
      case 'ZodBoolean': return { type: 'boolean' };
      case 'ZodDate': return { type: 'string', format: 'date-time' };
      case 'ZodNull': return { type: 'null' };
      case 'ZodLiteral': return { const: def.value };
      case 'ZodEnum': return { type: 'string', enum: [...(def.values as string[])] };
      case 'ZodNativeEnum': {
        const values = def.values as Record<string, unknown>;
        return { enum: Object.values(values).filter((v) => typeof v !== 'string' || typeof values[v] !== 'number') };
      }
      case 'ZodMap': return { type: 'object' };
      default: return null;
    }
  }

  private static convertCollection(typeName: string, def: IZodDef, depth: number): TJson | null {
    switch (typeName) {
      case 'ZodArray': return ZodJsonSchemaConverter.convertArray(def, depth);
      case 'ZodTuple': return { type: 'array', items: (def.items as unknown[]).map((item) => ZodJsonSchemaConverter.convertNode(item, depth + 1)) };
      case 'ZodSet': return { type: 'array', uniqueItems: true, items: ZodJsonSchemaConverter.convertNode(def.valueType, depth + 1) };
      case 'ZodObject': return ZodJsonSchemaConverter.convertObject(def, depth);
      case 'ZodRecord': return { type: 'object', additionalProperties: ZodJsonSchemaConverter.convertNode(def.valueType, depth + 1) };
      case 'ZodUnion':
      case 'ZodDiscriminatedUnion': {
        const options = Array.isArray(def.options) ? def.options : [...(def.options as Map<unknown, unknown>).values()];
        return { anyOf: options.map((option) => ZodJsonSchemaConverter.convertNode(option, depth + 1)) };
      }
      case 'ZodIntersection': return { allOf: [ZodJsonSchemaConverter.convertNode(def.left, depth + 1), ZodJsonSchemaConverter.convertNode(def.right, depth + 1)] };
      default: return null;
    }
  }

  private static convertWrapper(typeName: string, def: IZodDef, depth: number): TJson {
    switch (typeName) {
      case 'ZodOptional': return ZodJsonSchemaConverter.convertNode(def.innerType, depth + 1);
      case 'ZodNullable': return { anyOf: [ZodJsonSchemaConverter.convertNode(def.innerType, depth + 1), { type: 'null' }] };
      case 'ZodDefault': return ZodJsonSchemaConverter.convertDefault(def, depth);
      case 'ZodCatch':
      case 'ZodReadonly':
      case 'ZodBranded': return ZodJsonSchemaConverter.convertNode(def.innerType ?? def.type, depth + 1);
      case 'ZodEffects': return ZodJsonSchemaConverter.convertNode(def.schema, depth + 1);
      case 'ZodPipeline': return ZodJsonSchemaConverter.convertNode(def.in, depth + 1);
      case 'ZodLazy': return ZodJsonSchemaConverter.convertNode((def.getter as () => unknown)(), depth + 1);
      default: return {};
    }
  }

  private static convertNode(schema: unknown, depth: number): TJson {
    const def = defOf(schema);
    if (depth > 12 || !def.typeName) {
      return def.description ? { description: def.description } : {};
    }
    const out = ZodJsonSchemaConverter.convertPrimitive(def.typeName, def)
      ?? ZodJsonSchemaConverter.convertCollection(def.typeName, def, depth)
      ?? ZodJsonSchemaConverter.convertWrapper(def.typeName, def, depth);
    return def.description ? { ...out, description: def.description } : out;
  }
}

/**
 * The schema as JSON Schema; none -> anything.
 *
 * @deprecated Use ZodJsonSchemaConverter.convert(...) instead.
 */
export function jsonSchemaOf(schema: ZodTypeAny | null | undefined): TJson {
  return ZodJsonSchemaConverter.convert(schema);
}
