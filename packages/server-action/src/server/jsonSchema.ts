// An action's input schema (zod) as JSON Schema — what an assistant reads to call it as a tool and
// the workbench shows. Written against zod's own type tags, so a module carries no converter
// library; what JSON Schema cannot say (a refinement, a transform) is left out — the action still
// validates its input itself, this is only the description.
import type { ZodTypeAny } from 'zod';

type TJson = Record<string, unknown>;

interface IZodDef {
  readonly typeName?: string;
  readonly description?: string;
  readonly [key: string]: unknown;
}

const defOf = (schema: unknown): IZodDef => ((schema as { _def?: IZodDef } | null)?._def ?? {});

/** whether a property may be left out of its object */
function isOptional(schema: unknown): boolean {
  const def = defOf(schema);
  if (def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault') return true;
  if (def.typeName === 'ZodEffects' || def.typeName === 'ZodBranded' || def.typeName === 'ZodReadonly') return isOptional(def.schema ?? def.type ?? def.innerType);
  return false;
}

type TCheck = { kind: string; value?: unknown; regex?: RegExp; inclusive?: boolean };

const checksOf = (def: IZodDef): TCheck[] => (Array.isArray(def.checks) ? def.checks as TCheck[] : []);

function convert(schema: unknown, depth: number): TJson {
  const def = defOf(schema);
  const out = ((): TJson => {
    if (depth > 12) return {};
    switch (def.typeName) {
      case 'ZodString': {
        const json: TJson = { type: 'string' };
        for (const check of checksOf(def)) {
          if (check.kind === 'min') json.minLength = check.value;
          else if (check.kind === 'max') json.maxLength = check.value;
          else if (check.kind === 'length') json.minLength = json.maxLength = check.value;
          else if (check.kind === 'regex' && check.regex) json.pattern = check.regex.source;
          else if (check.kind === 'email') json.format = 'email';
          else if (check.kind === 'url') json.format = 'uri';
          else if (check.kind === 'uuid') json.format = 'uuid';
          else if (check.kind === 'datetime') json.format = 'date-time';
        }
        return json;
      }
      case 'ZodNumber': {
        const json: TJson = { type: checksOf(def).some((c) => c.kind === 'int') ? 'integer' : 'number' };
        for (const check of checksOf(def)) {
          if (check.kind === 'min') json[check.inclusive === false ? 'exclusiveMinimum' : 'minimum'] = check.value;
          else if (check.kind === 'max') json[check.inclusive === false ? 'exclusiveMaximum' : 'maximum'] = check.value;
        }
        return json;
      }
      case 'ZodBigInt': return { type: 'integer' };
      case 'ZodBoolean': return { type: 'boolean' };
      case 'ZodDate': return { type: 'string', format: 'date-time' };
      case 'ZodNull': return { type: 'null' };
      case 'ZodLiteral': return { const: def.value };
      case 'ZodEnum': return { type: 'string', enum: [...(def.values as string[])] };
      case 'ZodNativeEnum': {
        // a numeric enum maps both ways: its names are not its values
        const values = def.values as Record<string, unknown>;
        return { enum: Object.values(values).filter((v) => typeof v !== 'string' || typeof values[v] !== 'number') };
      }
      case 'ZodArray': {
        const json: TJson = { type: 'array', items: convert(def.type, depth + 1) };
        const min = (def.minLength as { value?: number } | null)?.value;
        const max = (def.maxLength as { value?: number } | null)?.value;
        if (typeof min === 'number') json.minItems = min;
        if (typeof max === 'number') json.maxItems = max;
        return json;
      }
      case 'ZodTuple': return { type: 'array', items: (def.items as unknown[]).map((item) => convert(item, depth + 1)) };
      case 'ZodSet': return { type: 'array', uniqueItems: true, items: convert(def.valueType, depth + 1) };
      case 'ZodObject': {
        const shape = typeof def.shape === 'function' ? (def.shape as () => Record<string, unknown>)() : {};
        const properties: TJson = {};
        const required: string[] = [];
        for (const [key, value] of Object.entries(shape)) {
          properties[key] = convert(value, depth + 1);
          if (!isOptional(value)) required.push(key);
        }
        const json: TJson = { type: 'object', properties };
        if (required.length) json.required = required;
        const rest = defOf(def.catchall).typeName;
        if (rest && rest !== 'ZodNever') json.additionalProperties = convert(def.catchall, depth + 1);
        else if (def.unknownKeys !== 'passthrough') json.additionalProperties = false;
        return json;
      }
      case 'ZodRecord': return { type: 'object', additionalProperties: convert(def.valueType, depth + 1) };
      case 'ZodMap': return { type: 'object' };
      case 'ZodUnion':
      case 'ZodDiscriminatedUnion': {
        const options = Array.isArray(def.options) ? def.options : [...(def.options as Map<unknown, unknown>).values()];
        return { anyOf: options.map((option) => convert(option, depth + 1)) };
      }
      case 'ZodIntersection': return { allOf: [convert(def.left, depth + 1), convert(def.right, depth + 1)] };
      case 'ZodOptional': return convert(def.innerType, depth + 1);
      case 'ZodNullable': return { anyOf: [convert(def.innerType, depth + 1), { type: 'null' }] };
      case 'ZodDefault': {
        const json = convert(def.innerType, depth + 1);
        try {
          return { ...json, default: (def.defaultValue as () => unknown)() };
        } catch {
          return json;
        }
      }
      case 'ZodCatch':
      case 'ZodReadonly':
      case 'ZodBranded': return convert(def.innerType ?? def.type, depth + 1);
      case 'ZodEffects': return convert(def.schema, depth + 1);
      case 'ZodPipeline': return convert(def.in, depth + 1);
      case 'ZodLazy': return convert((def.getter as () => unknown)(), depth + 1);
      default: return {};
    }
  })();
  return def.description ? { ...out, description: def.description } : out;
}

/** the schema as JSON Schema; none — anything */
export function jsonSchemaOf(schema: ZodTypeAny | null | undefined): TJson {
  return schema ? convert(schema, 0) : {};
}
