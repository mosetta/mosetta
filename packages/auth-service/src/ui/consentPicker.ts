import type { IIdentityConsentTemplate } from '@mosetta/identity';
import { escapeIdentityHtml as escape, identityScopeLabel } from './identityPage';

export function consentChoices(templates: readonly IIdentityConsentTemplate[]): string {
  const projects = new Map<string, { title: string; roles: string[] }>();
  for (const [index, template] of templates.entries()) {
    let project = projects.get(template.projectId);
    if (!project) {
      project = { title: escape(template.projectName), roles: [] };
      projects.set(template.projectId, project);
    }
    const role = escape(template.name);
    const operations = template.may.map((one, operation) => '<li><label class="choice choice--permission" data-consent-choice>'
      + '<input type="checkbox" name="permission.' + index + '.' + operation + '" value="yes">'
      + '<span><code data-consent-label>' + escape(one.permission) + '</code><span class="scope">' + identityScopeLabel(one.scopeId) + '</span></span></label></li>').join('');
    project.roles.push('<fieldset class="role" data-consent-role data-test-id="identity-consent-template-row">'
      + '<legend class="visually-hidden">' + project.title + ' — ' + role + '</legend>'
      + '<div class="consent-role-title" data-consent-role-title aria-hidden="true" hidden>' + role + '</div>'
      + '<label class="choice choice--role" data-consent-choice>'
      + '<input type="checkbox" name="template.' + index + '" value="yes"><span>'
      + '<strong data-consent-label>' + role + '</strong><span class="scope">Grant the full role</span></span></label>'
      + '<ul class="permissions">' + operations + '</ul></fieldset>');
  }
  const sections = Array.from(projects.values(), (project, index) => '<details class="consent-project" data-consent-project' + (index === 0 ? ' open' : '') + '>'
    + '<summary><span data-consent-project-name>' + project.title + '</span><span class="badge" data-consent-count hidden></span></summary>'
    + '<div class="roles">' + project.roles.join('') + '</div></details>').join('');
  return '<section class="section consent-picker" aria-labelledby="grant-heading"><h2 id="grant-heading">Access to grant</h2>'
    + '<p class="hint">Select an entire role or choose individual operations. Nothing is selected automatically.</p>'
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
          label, row, operation, description, input: label.querySelector('input'),
          query: [title, role, operation, scope].join(' ').toLowerCase(),
        };
      });
      return { group, choices, query: [title, role].join(' ').toLowerCase(), heading: group.querySelector('[data-consent-role-title]') };
    });
    return { section, roles, count: section.querySelector('[data-consent-count]') };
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

  search.closest('label').hidden = false;
  search.addEventListener('input', applyFilter);
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
  });
  picker.addEventListener('change', renderChips);
  window.addEventListener('pageshow', renderChips);
  applyFilter();
  renderChips();
})();`;
