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
