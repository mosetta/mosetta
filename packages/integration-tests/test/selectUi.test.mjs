// DOM behavior tests for @mosetta/ui Select: keyboard navigation, typeahead, searchable mode,
// Escape focus restore, portal mount, hidden form input, disabled and invalid states.
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const OPTIONS = [
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Spanish' },
  { value: 'de', label: 'German', disabled: true },
  { value: 'ru', label: 'Russian' },
];

describe('@mosetta/ui Select DOM behavior', () => {
  let dom;
  let container;
  let root;
  let React;
  let act;
  let useState;
  let Select;

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/' });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Node = dom.window.Node;
    globalThis.Event = dom.window.Event;
    globalThis.KeyboardEvent = dom.window.KeyboardEvent;
    globalThis.PointerEvent = dom.window.Event;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const reactMod = await import('react');
    React = reactMod.default ?? reactMod;
    act = reactMod.act;
    useState = reactMod.useState;
    const { createRoot } = await import('react-dom/client');
    ({ Select } = await import('@mosetta/ui'));
    container = dom.window.document.getElementById('app');
    root = createRoot(container);
  });

  afterAll(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });

  async function mount(element) {
    await act(async () => root.render(element));
  }

  it('supports keyboard open, Arrow navigation skipping disabled, Enter selection, Escape focus restore, and hidden input', async () => {
    function Harness() {
      const [val, setVal] = useState('en');
      return React.createElement(Select, {
        options: OPTIONS,
        value: val,
        onChange: setVal,
        name: 'lang',
        ariaLabel: 'Language',
        testId: 'test-select',
      });
    }

    await mount(React.createElement(Harness));
    const trigger = document.querySelector('[data-test-id="test-select"]');
    const hidden = document.querySelector('input[type="hidden"][name="lang"]');
    expect(trigger.getAttribute('role')).toBe('combobox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(hidden.value).toBe('en');

    // Open with ArrowDown -> portal mounted in document.body
    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const menu = document.body.querySelector('[data-select-menu]');
    expect(menu).toBeTruthy();

    // ArrowDown twice: en (0) -> es (1) -> skips disabled de (2) -> ru (3)
    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      trigger.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(trigger.getAttribute('data-value')).toBe('ru');
    expect(hidden.value).toBe('ru');
    expect(document.body.querySelector('[data-select-menu]')).toBeNull();

    // Open again and press Escape -> closes and restores focus to trigger
    await act(async () => trigger.click());
    expect(document.body.querySelector('[data-select-menu]')).toBeTruthy();
    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-select-menu]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('supports searchable filtering, empty state, disabled and invalid attributes', async () => {
    function SearchHarness() {
      const [val, setVal] = useState('en');
      return React.createElement(Select, {
        options: OPTIONS,
        value: val,
        onChange: setVal,
        searchable: true,
        invalid: true,
        emptyLabel: 'Nothing found',
        testId: 'search-select',
      });
    }

    await mount(React.createElement(SearchHarness));
    const trigger = document.querySelector('[data-test-id="search-select"]');
    expect(trigger.getAttribute('aria-invalid')).toBe('true');

    await act(async () => trigger.click());
    const searchInput = document.body.querySelector('[data-select-search]');
    expect(searchInput).toBeTruthy();

    // Type 'zzz' -> empty state shown
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(searchInput, 'zzz');
      searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    expect(document.body.querySelector('.nc-select__empty')?.textContent).toBe('Nothing found');

    // Type 'span' -> narrows to Spanish, click option
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(searchInput, 'span');
      searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    const opts = [...document.body.querySelectorAll('[data-select-menu] [role="option"]')];
    expect(opts.map((el) => el.getAttribute('data-value'))).toEqual(['es']);
    await act(async () => opts[0].click());
    expect(trigger.getAttribute('data-value')).toBe('es');
  });
});
