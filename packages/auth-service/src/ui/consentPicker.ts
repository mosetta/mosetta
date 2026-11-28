import type { IIdentityConsentTemplate } from '@mosetta/identity';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import { consentPickerScript } from './consentPickerScript';
import { escapeIdentityHtml as escape, identityScopeLabel } from './identityPage';
import { PROGRAM_KEY_PRESETS } from './keyPresets';
import type { TProgramKeyPresetId } from './keyPresets';

export { consentPickerScript };

export interface IConsentChoicesOptions {
  readonly preset?: TProgramKeyPresetId | null;
  readonly project?: string | null;
  readonly initialCeiling?: readonly IProjectAllowance[] | null;
  readonly mode?: 'indexed' | 'explicit';
}

export function encodeAllowanceValue(allowance: IProjectAllowance): string {
  return [
    encodeURIComponent(allowance.projectId),
    encodeURIComponent(allowance.permission),
    encodeURIComponent(allowance.scopeId),
  ].join('|');
}

export function decodeAllowanceValue(raw: string): IProjectAllowance | null {
  const parts = raw.split('|');
  if (parts.length !== 3) return null;
  try {
    const projectId = decodeURIComponent(parts[0]);
    const permission = decodeURIComponent(parts[1]);
    const scopeId = decodeURIComponent(parts[2]);
    if (!projectId || !permission || !scopeId) return null;
    return { projectId, permission, scopeId };
  } catch {
    // safe: malformed percent-encoding in submitted allowance is treated as invalid input
    return null;
  }
}

export function consentChoices(templates: readonly IIdentityConsentTemplate[], options: IConsentChoicesOptions = {}): string {
  const explicit = options.mode === 'explicit';
  const initialSet = new Set((options.initialCeiling ?? []).map(encodeAllowanceValue));
  const projects = new Map<string, { title: string; roles: string[]; hasChecked: boolean }>();
  for (const [index, template] of templates.entries()) {
    let project = projects.get(template.projectId);
    if (!project) {
      project = { title: escape(template.projectName), roles: [], hasChecked: false };
      projects.set(template.projectId, project);
    }
    const role = escape(template.name);
    const operations = template.may.map((one, operation) => {
      const encoded = encodeAllowanceValue(one);
      const checked = initialSet.has(encoded);
      if (checked) project.hasChecked = true;
      const nameAttr = explicit ? 'allow.' + index + '.' + operation : 'permission.' + index + '.' + operation;
      const valueAttr = explicit ? escape(encoded) : 'yes';
      return '<li><label class="choice choice--permission" data-consent-choice>'
        + '<input type="checkbox" name="' + nameAttr + '" value="' + valueAttr + '"' + (checked ? ' checked' : '') + '>'
        + '<span><code data-consent-label>' + escape(one.permission) + '</code><span class="scope">' + identityScopeLabel(one.scopeId) + '</span></span></label></li>';
    }).join('');
    const roleNameAttr = explicit ? 'role.' + index : 'template.' + index;
    const roleValueAttr = explicit ? escape(template.id) : 'yes';
    project.roles.push('<fieldset class="role" data-consent-role data-test-id="identity-consent-template-row">'
      + '<legend class="visually-hidden">' + project.title + ' — ' + role + '</legend>'
      + '<div class="consent-role-title" data-consent-role-title aria-hidden="true" hidden>' + role + '</div>'
      + '<label class="choice choice--role" data-consent-choice>'
      + '<input type="checkbox" name="' + roleNameAttr + '" value="' + roleValueAttr + '"><span>'
      + '<strong data-consent-label>' + role + '</strong><span class="scope">Grant the full role</span></span></label>'
      + '<ul class="permissions">' + operations + '</ul></fieldset>');
  }
  const projectList = Array.from(projects.values());
  const anyChecked = projectList.some((p) => p.hasChecked);
  const requestedProject = options.project?.toLowerCase() ?? null;
  const openIndex = requestedProject
    ? Math.max(0, projectList.findIndex((p) => p.title.toLowerCase() === requestedProject))
    : 0;
  const sections = projectList.map((project, index) => '<details class="consent-project" data-consent-project'
    + ((anyChecked ? project.hasChecked : index === openIndex) ? ' open' : '') + '>'
    + '<summary><span data-consent-project-name>' + project.title + '</span><span class="badge" data-consent-count hidden></span></summary>'
    + '<div class="roles">' + project.roles.join('') + '</div></details>').join('');
  const presetButtons = PROGRAM_KEY_PRESETS.map((preset) => '<button type="button" class="preset-pill" data-consent-preset="' + escape(preset.id) + '" '
    + 'data-preset-permissions="' + escape(preset.permissions.join(',')) + '" '
    + 'data-preset-expiry="' + escape(preset.defaultExpiry) + '" aria-pressed="false">'
    + escape(preset.name) + '<span>' + escape(preset.permissions.join(' + ')) + '</span></button>').join('');
  return '<section class="section consent-picker" aria-labelledby="grant-heading"'
    + (options.preset ? ' data-initial-preset="' + escape(options.preset) + '"' : '')
    + (options.project ? ' data-initial-project="' + escape(options.project) + '"' : '')
    + '><h2 id="grant-heading">Access to grant</h2>'
    + '<p class="hint">Choose a quick preset, select an entire role, or pick individual operations. You always review before granting.</p>'
    + '<div class="preset-bar" data-consent-presets hidden>' + presetButtons
    + '<button type="button" class="preset-pill preset-pill--quiet" data-consent-clear>Clear<span>Reset selection</span></button></div>'
    + '<p class="notice" data-consent-preset-status role="status" hidden></p>'
    + '<section class="consent-selected" data-consent-selected hidden aria-labelledby="consent-selected-heading">'
    + '<h3 id="consent-selected-heading">Selected access</h3>'
    + '<ul aria-label="Selected roles and operations" data-consent-chips></ul></section>'
    + '<span class="visually-hidden" data-consent-total role="status"></span>'
    + '<label class="field consent-search" for="consent-search" hidden>Find access'
    + '<input type="search" id="consent-search" placeholder="Search projects, roles, operations or scopes" autocomplete="off" spellcheck="false"></label>'
    + '<p class="notice" data-consent-empty role="status" hidden>No matching access. Try a different search.</p>'
    + '<div class="consent-projects">' + sections + '</div></section>';
}
