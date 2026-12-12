import type {
  IIdentityAccountCursor,
  IIdentityAccountFamily,
  TProgramKeyExpiry,
} from '@mosetta/identity';
import type { TPlatformTheme } from '@mosetta/ui/platform-theme';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import { escapeIdentityHtml as escape, identityPage, identityScopeLabel } from '../ui/identityPage';
import {
  isNoExpirationSession,
  PROGRAM_KEY_EXPIRY_OPTIONS,
  PROGRAM_KEY_PRESETS,
} from '../ui/keyPresets';
import type { IProgramKeyPreset } from '../ui/keyPresets';
import { AccountProgramViews, formatAccountInstant } from './accountProgramViews';
import type { IProgramKeyPageViewModel } from './accountProgramViews';

export { AccountProgramViews };
export type { IProgramKeyPageViewModel };

export interface IAccountPageViewModel {
  readonly kind: 'session' | 'program';
  readonly theme?: TPlatformTheme | null;
  readonly login: string;
  readonly home: string;
  readonly currentSessionId: string;
  readonly items: readonly IIdentityAccountFamily[];
  readonly projectNames: Readonly<Record<string, string>>;
  readonly before?: IIdentityAccountCursor;
  readonly next?: IIdentityAccountCursor | null;
  readonly preset: IProgramKeyPreset | null;
  readonly project: string | null;
  readonly selectedExpiry: TProgramKeyExpiry;
  readonly prefilledLabel: string;
  readonly updated: boolean;
  readonly canEditProgram: boolean;
}

interface IAccountSectionOptions {
  readonly kind: 'session' | 'program';
  readonly title: string;
  readonly description: string;
  readonly empty: string;
  readonly view: IAccountPageViewModel;
}

interface IFamilyRowOptions {
  readonly family: IIdentityAccountFamily;
  readonly currentSessionId: string;
  readonly projectNames: Readonly<Record<string, string>>;
  readonly canEditProgram: boolean;
}

function projectDisplayName(
  projectId: string,
  projectNames: Readonly<Record<string, string>>,
): { readonly label: string; readonly title: string } {
  if (projectId === 'platform') return { label: 'Account', title: 'Platform account' };
  const known = projectNames[projectId];
  if (known) return { label: known, title: projectId };
  const short = projectId.length > 12 ? projectId.slice(0, 8) + '\u2026' : projectId;
  return { label: 'Deleted project (' + short + ')', title: projectId };
}

function renderCeiling(
  ceiling: readonly IProjectAllowance[] | null,
  projectNames: Readonly<Record<string, string>>,
): string {
  if (ceiling === null) return '';
  const groups = new Map<string, IProjectAllowance[]>();
  for (const one of ceiling) {
    let list = groups.get(one.projectId);
    if (!list) {
      list = [];
      groups.set(one.projectId, list);
    }
    list.push(one);
  }
  const blocks = Array.from(groups.entries()).map(([projectId, items]) => {
    const display = projectDisplayName(projectId, projectNames);
    const listItems = items.map((one) => '<li class="grant-project__item"><code>' + escape(one.permission) + '</code>'
      + '<span class="grant-project__scope">' + identityScopeLabel(one.scopeId) + '</span></li>').join('');
    return '<div class="grant-project">'
      + '<div class="grant-project__name" title="' + escape(display.title) + '">' + escape(display.label) + '</div>'
      + '<ul class="grant-project__list">' + listItems + '</ul></div>';
  }).join('');
  return '<details><summary>Access granted (' + ceiling.length + ')</summary><div class="grant-projects">' + blocks + '</div></details>';
}

function renderPresetLink(presetId: string | null, project: string | null): string {
  const params = new URLSearchParams();
  if (presetId) params.set('preset', presetId);
  if (project) params.set('project', project);
  const qs = params.toString();
  return (qs ? '/account?' + qs : '/account') + '#key-heading';
}

function renderFamilyActions(options: IFamilyRowOptions, ended: boolean): string {
  const { family, currentSessionId, canEditProgram } = options;
  const formFields = '<input type="hidden" name="id" value="' + escape(family.id) + '">'
    + (family.kind === 'session' ? '<input type="hidden" name="view" value="session">' : '');
  if (ended) {
    return '<div class="family-actions">'
      + '<form method="post" action="/account/delete">' + formFields
      + '<button class="button button--danger" type="submit" data-test-id="identity-account-delete">Delete</button></form></div>';
  }
  const editLink = family.kind === 'program' && canEditProgram
    ? '<a class="button" href="/account/program/edit?id=' + encodeURIComponent(family.id) + '" data-test-id="identity-account-edit-access">Edit access</a>'
    : '';
  const revokeLabel = family.id === currentSessionId
    ? 'Sign out this session'
    : family.kind === 'program' ? 'Revoke key' : 'Revoke session';
  return '<div class="family-actions">' + editLink
    + '<form method="post" action="/account/revoke">' + formFields
    + '<button class="button button--danger" type="submit" data-test-id="identity-account-revoke">'
    + revokeLabel + '</button></form></div>';
}

/** Pure HTML renderers for the main `/account` session and program list page. */
export class AccountViews {
  static isEnded(family: IIdentityAccountFamily): boolean {
    return family.revokedAt !== null || family.expiresAt <= Math.floor(Date.now() / 1000);
  }

  private static renderFamilyRow(options: IFamilyRowOptions): string {
    const { family, currentSessionId, projectNames } = options;
    const ended = AccountViews.isEnded(family);
    const status = ended ? (family.revokedAt === null ? 'Expired' : 'Revoked') : 'Active';
    const expiryHtml = isNoExpirationSession(family.createdAt, family.expiresAt)
      ? 'Never (until revoked)'
      : formatAccountInstant(family.expiresAt);
    const verifiedHtml = family.lastVerifiedAtMs === null ? 'Not recorded' : formatAccountInstant(family.lastVerifiedAtMs / 1000);
    return '<article class="panel" data-test-id="identity-account-family" data-kind="' + family.kind + '">'
      + '<header class="family-heading"><h3>' + escape(family.label) + '</h3><div class="badges">'
      + (family.id === currentSessionId ? '<span class="badge badge--current">This session</span>' : '')
      + '<span class="badge' + (ended ? '' : ' badge--active') + '">' + status + '</span></div></header>'
      + '<dl class="family-meta"><div><dt>Created</dt><dd>' + formatAccountInstant(family.createdAt) + '</dd></div>'
      + '<div><dt>Expires</dt><dd>' + expiryHtml + '</dd></div>'
      + '<div><dt>Last fully verified identity</dt><dd>' + verifiedHtml + '</dd></div>'
      + (family.revokedAt === null ? '' : '<div><dt>Revoked</dt><dd>' + formatAccountInstant(family.revokedAt) + '</dd></div>') + '</dl>'
      + (family.clientId ? '<p class="hint">Client <code>' + escape(family.clientId) + '</code></p>' : '')
      + renderCeiling(family.ceiling, projectNames)
      + renderFamilyActions(options, ended) + '</article>';
  }

  private static renderSection(options: IAccountSectionOptions): string {
    const { kind, title, description, empty, view } = options;
    const subset = view.items.filter((one) => one.kind === kind);
    const endedCount = subset.filter((one) => AccountViews.isEnded(one)).length;
    const items = subset.map((family) => AccountViews.renderFamilyRow({
      family,
      currentSessionId: view.currentSessionId,
      projectNames: view.projectNames,
      canEditProgram: view.canEditProgram,
    })).join('');
    const clearButton = endedCount > 0
      ? '<form method="post" action="/account/clear-ended"><input type="hidden" name="kind" value="' + kind + '">'
        + '<button class="button button--quiet" type="submit" data-test-id="identity-account-clear-ended">Clear ended (' + endedCount + ')</button></form>'
      : '';
    return '<section class="section" aria-labelledby="' + kind + '-heading">'
      + '<div class="section-header"><h2 id="' + kind + '-heading">' + title + '</h2>' + clearButton + '</div>'
      + '<p class="hint">' + description + '</p>' + (items || '<p class="panel">' + empty + '</p>') + '</section>';
  }

  private static renderKeyCreator(view: IAccountPageViewModel): string {
    const presetLinks = PROGRAM_KEY_PRESETS.map((item) => '<a class="preset-pill'
      + (view.preset?.id === item.id ? ' preset-pill--active' : '') + '" href="' + escape(renderPresetLink(item.id, view.project)) + '">'
      + escape(item.name) + '<span>' + escape(item.permissions.join(' + ')) + '</span></a>').join('')
      + '<a class="preset-pill preset-pill--quiet' + (!view.preset ? ' preset-pill--active' : '') + '" href="'
      + escape(renderPresetLink(null, view.project)) + '">Custom<span>Choose on next screen</span></a>';
    const expiryOptions = PROGRAM_KEY_EXPIRY_OPTIONS.map((opt) => '<option value="' + escape(opt.value) + '"'
      + (opt.value === view.selectedExpiry ? ' selected' : '') + '>' + escape(opt.label) + '</option>').join('');
    const presetNotice = view.preset
      ? '<p class="notice" data-test-id="identity-account-preset-notice">Preset <strong>' + escape(view.preset.name) + '</strong>'
        + (view.project ? ' for project <code>' + escape(view.project) + '</code>' : '') + ': ' + escape(view.preset.description) + '</p>'
      : (view.project ? '<p class="notice">Project <code>' + escape(view.project) + '</code> will be opened on the next screen.</p>' : '');
    return '<section class="panel" aria-labelledby="key-heading"><h2 id="key-heading">Create a program key</h2>'
      + '<p>Pick a quick preset or choose custom permissions on the next screen.</p>'
      + '<div class="preset-bar" aria-label="Key presets">' + presetLinks + '</div>' + presetNotice
      + '<form method="post" action="/account/program/start">'
      + (view.preset ? '<input type="hidden" name="preset" value="' + escape(view.preset.id) + '">' : '')
      + (view.project ? '<input type="hidden" name="project" value="' + escape(view.project) + '">' : '')
      + '<div class="form-grid"><label class="field">Label<input name="label" maxlength="160" required autocomplete="off" value="'
      + escape(view.prefilledLabel) + '" placeholder="e.g. GitHub Actions (my-site)"></label>'
      + '<label class="field">Expiration<select name="expires">' + expiryOptions + '</select></label></div>'
      + '<div class="actions"><button class="button button--primary" type="submit" data-test-id="identity-account-new-program">Review access</button></div></form>'
      + '<p class="hint">Connecting the CLI locally? Run <code>mosetta login</code> in your terminal.</p></section>';
  }

  static path(kind: IAccountPageViewModel['kind'], before?: IIdentityAccountCursor | null): string {
    const params = new URLSearchParams();
    if (kind === 'session') params.set('view', 'sessions');
    if (before) {
      params.set('beforeAt', String(before.createdAt));
      params.set('beforeId', before.id);
    }
    const query = params.toString();
    return query ? '/account?' + query : '/account';
  }

  static renderAccountPage(view: IAccountPageViewModel): Response {
    const sessions = view.kind === 'session';
    const next = view.next ? '<div class="actions"><a class="button" rel="next" href="'
      + escape(AccountViews.path(view.kind, view.next)) + '">Older connections</a></div>' : '';
    const updatedBanner = view.updated
      ? '<p class="notice notice--success" role="status" data-test-id="identity-account-updated">Program key access updated. Changes take effect within 10 seconds — no need to replace your token.</p>'
      : '';
    const tabs = '<nav class="navigation account-tabs" aria-label="Connections">'
      + '<a class="button" href="/account"' + (sessions ? '' : ' aria-current="page"') + '>API keys</a>'
      + '<a class="button" href="/account?view=sessions"' + (sessions ? ' aria-current="page"' : '') + '>Sessions</a>'
      + (sessions ? '' : '<a class="button button--quiet" href="#key-heading">Create a key</a>') + '</nav>';
    const section = sessions
      ? AccountViews.renderSection({
        kind: 'session',
        title: 'Browser sessions',
        description: 'Last verified activity is sampled after a full identity check. Cached requests and successful actions are not counted individually.',
        empty: 'No browser sessions on this page.',
        view,
      })
      : AccountViews.renderSection({
        kind: 'program',
        title: 'Programs',
        description: 'Program keys stay active when you sign out of a browser session. Edit their access or revoke them here.',
        empty: 'No program connections on this page.',
        view,
      });
    const creator = sessions ? '' : AccountViews.renderKeyCreator(view);
    const preselected = Boolean(view.preset || view.project || view.prefilledLabel);
    const body = '<p class="lead">Signed in as <strong>' + escape(view.login) + '</strong></p>'
      + tabs + updatedBanner + (preselected ? creator : '') + section + next + (preselected ? '' : creator);
    const navigation = '<nav class="navigation" aria-label="Account navigation">'
      + '<a class="button button--quiet" href="' + escape(view.home) + '">Projects</a>'
      + (view.before ? '<a class="button button--quiet" href="' + AccountViews.path(view.kind) + '">Latest connections</a>' : '')
      + '<form method="post" action="/account/theme"><input type="hidden" name="view" value="' + view.kind + '">'
      + '<button class="button button--quiet theme-toggle--light" name="theme" value="light" type="submit">Light theme</button>'
      + '<button class="button button--quiet theme-toggle--dark" name="theme" value="dark" type="submit">Dark theme</button></form></nav>';
    return identityPage('Sessions and program keys', body, {
      layout: 'account',
      theme: view.theme,
      privateAccount: true,
      originCheckedForm: true,
      navigation,
    });
  }
}
