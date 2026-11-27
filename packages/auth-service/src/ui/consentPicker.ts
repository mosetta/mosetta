import type { IIdentityConsentTemplate } from '@mosetta/identity';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import { escapeIdentityHtml as escape, identityScopeLabel } from './identityPage';
import { PROGRAM_KEY_PRESETS } from './keyPresets';
import type { TProgramKeyPresetId } from './keyPresets';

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

// Static consent-only code. The server owns checkbox names and validates their submitted values.
export const consentPickerScript = String.raw`
(() => {
  const picker = document.querySelector('.consent-picker');
  const search = picker.querySelector('#consent-search');
  const selection = picker.querySelector('[data-consent-selected]');
  const chips = picker.querySelector('[data-consent-chips]');
  const total = picker.querySelector('[data-consent-total]');
  const empty = picker.querySelector('[data-consent-empty]');
  const presetBar = picker.querySelector('[data-consent-presets]');
  const presetStatus = picker.querySelector('[data-consent-preset-status]');
  const presetButtons = Array.from(picker.querySelectorAll('[data-consent-preset]'));
  const clearButton = picker.querySelector('[data-consent-clear]');
  const expirySelect = document.querySelector('select[name="expires"]');
  let expiryTouched = false;
  if (expirySelect) expirySelect.addEventListener('change', () => { expiryTouched = true; });
  const text = (node, selector) => node.querySelector(selector).textContent.trim();
  const projects = Array.from(picker.querySelectorAll('[data-consent-project]'), (section) => {
    const title = text(section, '[data-consent-project-name]');
    const roles = Array.from(section.querySelectorAll('[data-consent-role]'), (group) => {
      const role = text(group, '[data-consent-label]');
      const choices = Array.from(group.querySelectorAll('[data-consent-choice]'), (label, index) => {
        const operation = text(label, '[data-consent-label]');
        const scope = index ? text(label, '.scope') : '';
        const row = index ? label.parentElement : label;
        const description = index ? [title, role, scope].join(' · ') : title;
        return {
          label, row, operation, description, input: label.querySelector('input'), isRole: index === 0,
          query: [title, role, operation, scope].join(' ').toLowerCase(),
        };
      });
      return { group, choices, query: [title, role].join(' ').toLowerCase(), heading: group.querySelector('[data-consent-role-title]') };
    });
    return { section, title, roles, count: section.querySelector('[data-consent-count]') };
  });

  let beforeSearch = null;
  let highlighted = null;
  const applyFilter = () => {
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const searching = terms.length > 0;
    if (searching && !beforeSearch) beforeSearch = projects.map(({ section }) => section.open);
    const matches = (value) => terms.every((term) => value.includes(term));
    let any = false;
    projects.forEach(({ section, roles }, index) => {
      let projectMatch = false;
      for (const { group, choices, query, heading } of roles) {
        const wholeRoleMatches = matches(query);
        choices[0].row.hidden = !wholeRoleMatches;
        heading.hidden = wholeRoleMatches;
        let roleMatch = false;
        for (const [at, choice] of choices.entries()) {
          if (at === 0) continue;
          const visible = matches(choice.query);
          choice.row.hidden = !visible;
          roleMatch ||= visible;
        }
        const visible = wholeRoleMatches || roleMatch;
        group.hidden = !visible;
        projectMatch ||= visible;
      }
      section.hidden = !projectMatch;
      if (searching) section.open = projectMatch;
      else if (beforeSearch) section.open = beforeSearch[index];
      any ||= projectMatch;
    });
    if (!searching) beforeSearch = null;
    empty.hidden = any;
  };

  const reveal = (section, choice) => {
    if (search.value) {
      search.value = '';
      applyFilter();
    }
    section.open = true;
    if (highlighted) highlighted.removeAttribute('data-consent-highlight');
    highlighted = choice.label;
    highlighted.setAttribute('data-consent-highlight', '');
    choice.input.focus({ preventScroll: true });
    choice.label.scrollIntoView({ block: 'center' });
    choice.input.addEventListener('blur', () => choice.label.removeAttribute('data-consent-highlight'), { once: true });
  };

  const renderChips = () => {
    const items = document.createDocumentFragment();
    let selected = 0;
    for (const { section, roles, count } of projects) {
      let inProject = 0;
      for (const { choices } of roles) {
        for (const choice of choices) {
          if (!choice.input.checked) continue;
          const li = document.createElement('li');
          const button = document.createElement('button');
          const context = document.createElement('span');
          button.type = 'button';
          button.className = 'consent-chip';
          context.textContent = choice.description;
          button.append(choice.operation, context);
          button.addEventListener('click', () => reveal(section, choice));
          li.append(button);
          items.append(li);
          inProject += 1;
        }
      }
      count.hidden = !inProject;
      count.textContent = inProject + ' selected';
      selected += inProject;
    }
    chips.replaceChildren(items);
    selection.hidden = !selected;
    total.textContent = selected + ' selected';
  };

  const setActivePreset = (presetId) => {
    for (const btn of presetButtons) {
      btn.setAttribute('aria-pressed', btn.dataset.consentPreset === presetId ? 'true' : 'false');
    }
  };

  const clearAll = () => {
    for (const { roles } of projects) {
      for (const { choices } of roles) {
        for (const choice of choices) choice.input.checked = false;
      }
    }
    setActivePreset(null);
    if (presetStatus) presetStatus.hidden = true;
    renderChips();
  };

  const targetProjectForPreset = (preferredName) => {
    if (preferredName) {
      const needle = preferredName.toLowerCase();
      const exact = projects.find((p) => p.title.toLowerCase() === needle);
      if (exact) return exact;
    }
    const opened = projects.find((p) => p.section.open);
    return opened || projects[0] || null;
  };

  const applyPreset = (button, preferredProject, autoFromLink) => {
    const wanted = new Set((button.dataset.presetPermissions || '').split(',').filter(Boolean));
    const target = targetProjectForPreset(preferredProject);
    if (!target) return;
    clearAll();
    target.section.open = true;
    const matched = new Set();
    for (const { choices } of target.roles) {
      for (const choice of choices) {
        if (!choice.isRole && wanted.has(choice.operation)) {
          choice.input.checked = true;
          matched.add(choice.operation);
        }
      }
    }
    setActivePreset(button.dataset.consentPreset || null);
    if (expirySelect && !expiryTouched && button.dataset.presetExpiry && !autoFromLink) {
      expirySelect.value = button.dataset.presetExpiry;
    }
    if (presetStatus) {
      const label = button.firstChild ? button.firstChild.textContent.trim() : 'Preset';
      presetStatus.textContent = matched.size
        ? 'Preset "' + label + '" selected ' + matched.size + ' operation(s) for ' + target.title + ' — review and click Grant access.'
        : 'Preset "' + label + '" found no matching operations in ' + target.title + '.';
      presetStatus.hidden = false;
    }
    renderChips();
  };

  if (presetBar) presetBar.hidden = false;
  for (const btn of presetButtons) {
    btn.addEventListener('click', () => applyPreset(btn, picker.dataset.initialProject || null, false));
  }
  if (clearButton) clearButton.addEventListener('click', clearAll);

  search.closest('label').hidden = false;
  search.addEventListener('input', applyFilter);
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
  });
  picker.addEventListener('change', (event) => {
    if (event.target && event.target.type === 'checkbox') setActivePreset(null);
    renderChips();
  });
  window.addEventListener('pageshow', renderChips);
  applyFilter();
  if (picker.dataset.initialPreset) {
    const initialBtn = presetButtons.find((b) => b.dataset.consentPreset === picker.dataset.initialPreset);
    if (initialBtn) applyPreset(initialBtn, picker.dataset.initialProject || null, true);
  }
  renderChips();
})();`;
