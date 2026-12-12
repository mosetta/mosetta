import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { IIdentityAccountCursor, IIdentityConsentTemplate, TProgramKeyExpiry } from '@mosetta/identity';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import { decodeAllowanceValue, encodeAllowanceValue } from '../ui/consentPicker';
import {
  defaultLabelForPreset,
  programKeyExpiryOf,
  programKeyPresetOf,
  programProjectHintOf,
} from '../ui/keyPresets';
import type { IProgramKeyPreset } from '../ui/keyPresets';
import { AuthHttpProtocol } from './httpProtocol';

const PAGINATION_KEYS = new Set(['beforeAt', 'beforeId']);
const PRESET_KEYS = new Set(['preset', 'project', 'label', 'expires']);
const ACCOUNT_QUERY_KEYS = new Set(['beforeAt', 'beforeId', 'preset', 'project', 'label', 'expires', 'updated', 'view']);
const CALLBACK_QUERY_KEYS = new Set(['state', 'code', 'error']);
const START_FORM_KEYS = new Set(['label', 'preset', 'project', 'expires']);
const EDIT_ROLE_FIELD_RE = /^role\.(0|[1-9]\d{0,2})$/;
const EDIT_ALLOW_FIELD_RE = /^allow\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,3})$/;

export interface IParsedAccountQuery {
  readonly kind: 'session' | 'program';
  readonly before?: IIdentityAccountCursor;
  readonly preset: IProgramKeyPreset | null;
  readonly project: string | null;
  readonly selectedExpiry: TProgramKeyExpiry;
  readonly prefilledLabel: string;
  readonly updated: boolean;
}

export interface IParsedProgramStartForm {
  readonly label: string;
  readonly preset: IProgramKeyPreset | null;
  readonly project: string | null;
  readonly expires: TProgramKeyExpiry | null;
}

function parseOptional<T>(raw: string | null, parser: (value: string) => T | null): T | null {
  if (raw === null) return null;
  const parsed = parser(raw);
  if (!parsed) throw new IdentityError('INVALID_REQUEST');
  return parsed;
}

function parsePaginationCursor(query: URLSearchParams): IIdentityAccountCursor {
  const beforeAt = query.get('beforeAt');
  if (!query.has('beforeId') || !beforeAt || !/^\d+$/.test(beforeAt)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return { createdAt: Number(beforeAt), id: query.get('beforeId') ?? '' };
}

function parseOptionalLabel(query: URLSearchParams): string | null {
  const labelRaw = query.get('label');
  if (labelRaw === null || labelRaw === '') return null;
  const trimmed = labelRaw.trim();
  if (!AccessPassPolicy.text(trimmed, 160)) throw new IdentityError('INVALID_REQUEST');
  return trimmed;
}

/** Validates query strings and form submissions for `/account` endpoints. */
export class AccountRequestParser {
  static parseAccountQuery(query: URLSearchParams): IParsedAccountQuery {
    if (!AuthHttpProtocol.hasUniqueKeys(query, ACCOUNT_QUERY_KEYS)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const keys = [...query.keys()];
    const hasPagination = keys.some((key) => PAGINATION_KEYS.has(key));
    const hasPreset = keys.some((key) => PRESET_KEYS.has(key));
    if (hasPagination && hasPreset) throw new IdentityError('INVALID_REQUEST');

    const view = query.get('view');
    if (view !== null && view !== 'sessions') throw new IdentityError('INVALID_REQUEST');
    const before = hasPagination ? parsePaginationCursor(query) : undefined;
    const preset = parseOptional(query.get('preset'), programKeyPresetOf);
    const project = parseOptional(query.get('project'), programProjectHintOf);
    const expires = parseOptional(query.get('expires'), programKeyExpiryOf);
    const label = parseOptionalLabel(query);
    const updatedRaw = query.get('updated');
    if (updatedRaw !== null && updatedRaw !== '1') throw new IdentityError('INVALID_REQUEST');

    return {
      kind: view === 'sessions' ? 'session' : 'program',
      before,
      preset,
      project,
      selectedExpiry: expires ?? preset?.defaultExpiry ?? 'never',
      prefilledLabel: label ?? defaultLabelForPreset(preset, project),
      updated: updatedRaw === '1',
    };
  }

  static parseCallbackQuery(query: URLSearchParams): { readonly state: string; readonly code: string | null } {
    if (
      !AuthHttpProtocol.hasUniqueKeys(query, CALLBACK_QUERY_KEYS)
      || query.has('code') === query.has('error')
      || (query.has('error') && query.get('error') !== 'access_denied')
    ) {
      throw new IdentityError('INVALID_REQUEST');
    }
    return { state: query.get('state') ?? '', code: query.get('code') };
  }

  static parseEditIdQuery(query: URLSearchParams): string {
    const keys = [...query.keys()];
    if (keys.length !== 1 || keys[0] !== 'id' || query.getAll('id').length !== 1) {
      throw new IdentityError('INVALID_REQUEST');
    }
    return query.get('id') ?? '';
  }

  static parseEditFormId(fields: Record<string, string>): string {
    const id = fields.id;
    const validKeys = Object.keys(fields).every(
      (key) => key === 'id' || EDIT_ROLE_FIELD_RE.test(key) || EDIT_ALLOW_FIELD_RE.test(key),
    );
    if (!id || !validKeys) throw new IdentityError('INVALID_REQUEST');
    return id;
  }

  static resolveEditAllowances(
    fields: Record<string, string>,
    templates: readonly IIdentityConsentTemplate[],
  ): readonly IProjectAllowance[] {
    const templateById = new Map(templates.map((one) => [one.id, one]));
    const allowedKeys = new Map<string, IProjectAllowance>();
    for (const template of templates) {
      for (const one of template.may) allowedKeys.set(encodeAllowanceValue(one), one);
    }
    const chosen: IProjectAllowance[] = [];
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'id') continue;
      if (key.startsWith('role.')) {
        const template = templateById.get(value);
        if (!template) throw new IdentityError('INVALID_REQUEST');
        chosen.push(...template.may);
      } else if (key.startsWith('allow.')) {
        const parsed = decodeAllowanceValue(value);
        const matched = parsed ? allowedKeys.get(encodeAllowanceValue(parsed)) : undefined;
        if (!matched) throw new IdentityError('INVALID_REQUEST');
        chosen.push(matched);
      }
    }
    return chosen;
  }

  static parseProgramStartForm(fields: Record<string, string>): IParsedProgramStartForm {
    if (fields.label === undefined || Object.keys(fields).some((key) => !START_FORM_KEYS.has(key))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const preset = fields.preset ? programKeyPresetOf(fields.preset) : null;
    if (fields.preset && !preset) throw new IdentityError('INVALID_REQUEST');
    const project = fields.project ? programProjectHintOf(fields.project) : null;
    if (fields.project && !project) throw new IdentityError('INVALID_REQUEST');
    const expires = fields.expires ? programKeyExpiryOf(fields.expires) : null;
    if (fields.expires && !expires) throw new IdentityError('INVALID_REQUEST');
    return { label: fields.label.trim(), preset, project, expires };
  }
}
