// @vitest-environment jsdom
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Checkbox,
  CopyButton,
  FieldRow,
  IconButton,
  SearchInput,
  Switch,
} from '../src/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface IMounted {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly rerender: (el: ReturnType<typeof createElement>) => void;
  readonly unmount: () => void;
}

function mount(element: ReturnType<typeof createElement>, theme = 'dark'): IMounted {
  const container = document.createElement('div');
  container.className = 'dui-root';
  container.setAttribute('data-theme', theme);
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    root,
    rerender: (next) => {
      act(() => {
        root.render(next);
      });
    },
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function fireInput(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  act(() => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('IconButton', () => {
  it('renders variants, sizes, active state, tooltip, ref, and triggers onClick', () => {
    const ref = createRef<HTMLButtonElement>();
    const onClick = vi.fn();
    const view = mount(
      createElement(IconButton, {
        ref,
        'aria-label': 'Delete item',
        variant: 'danger',
        size: 'sm',
        active: true,
        tooltip: 'Delete this item permanently',
        testId: 'del-btn',
        onClick,
      }, '×'),
    );

    const button = view.container.querySelector<HTMLButtonElement>('[data-test-id="del-btn"]');
    expect(button).toBeTruthy();
    expect(ref.current).toBe(button);
    expect(button?.type).toBe('button');
    expect(button?.getAttribute('aria-label')).toBe('Delete item');
    expect(button?.getAttribute('data-tooltip')).toBe('Delete this item permanently');
    expect(button?.getAttribute('data-active')).toBe('true');
    expect(button?.className).toContain('dui-icon-btn--danger');
    expect(button?.className).toContain('dui-icon-btn--sm');
    expect(button?.className).toContain('dui-icon-btn--active');

    act(() => {
      button?.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});

describe('SearchInput', () => {
  it('shows hotkey hint when empty, clears on click and Escape, and restores focus', () => {
    const onChange = vi.fn();
    const onClear = vi.fn();
    const ref = createRef<HTMLInputElement>();

    const view = mount(
      createElement(SearchInput, {
        ref,
        value: '',
        onChange,
        hotkeyHint: '⌘K',
        size: 'sm',
        placeholder: 'Filter pages',
        testId: 'pages-search',
      }),
    );

    const input = view.container.querySelector<HTMLInputElement>('[data-test-id="pages-search-input"]');
    expect(ref.current).toBe(input);
    expect(view.container.querySelector('.dui-search__hint')?.textContent).toBe('⌘K');
    expect(view.container.querySelector('[data-test-id="pages-search-clear"]')).toBeNull();

    fireInput(input!, 'pricing');
    expect(onChange).toHaveBeenCalledWith('pricing');

    view.rerender(
      createElement(SearchInput, {
        ref,
        value: 'pricing',
        onChange,
        onClear,
        hotkeyHint: '⌘K',
        testId: 'pages-search',
      }),
    );

    expect(view.container.querySelector('.dui-search__hint')).toBeNull();
    const clearBtn = view.container.querySelector<HTMLButtonElement>('[data-test-id="pages-search-clear"]');
    expect(clearBtn?.getAttribute('aria-label')).toBe('Clear search');

    act(() => {
      clearBtn?.click();
    });
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);

    // Escape clears when no custom onClear is passed
    const onChangeEsc = vi.fn();
    view.rerender(
      createElement(SearchInput, {
        value: 'hero',
        onChange: onChangeEsc,
        testId: 'pages-search',
      }),
    );
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      input!.dispatchEvent(escEvent);
    });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(onChangeEsc).toHaveBeenCalledWith('');

    // Disabled state hides clear button and applies disabled class
    view.rerender(
      createElement(SearchInput, {
        value: 'locked',
        onChange: onChangeEsc,
        disabled: true,
        testId: 'pages-search',
      }),
    );
    expect(view.container.querySelector('[data-test-id="pages-search"]')?.className).toContain('dui-search--disabled');
    expect(view.container.querySelector('[data-test-id="pages-search-clear"]')).toBeNull();
    view.unmount();
  });

  it('supports callback ref and respects prevented Escape keyDown', () => {
    const captured: Array<HTMLInputElement | null> = [];
    const onChange = vi.fn();
    const view = mount(
      createElement(SearchInput, {
        ref: (el: HTMLInputElement | null) => {
          captured.push(el);
        },
        value: 'abc',
        onChange,
        onKeyDown: (event) => {
          if (event.key === 'Escape') event.preventDefault();
        },
        testId: 'cb-search',
      }),
    );

    const input = view.container.querySelector<HTMLInputElement>('[data-test-id="cb-search-input"]')!;
    expect(captured[0]).toBe(input);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('Switch', () => {
  it('implements role="switch", aria-checked, label/description wiring, hidden input, and disabled guard', () => {
    const onCheckedChange = vi.fn();
    const view = mount(
      createElement(Switch, {
        checked: false,
        onCheckedChange,
        label: 'Enable SSR cache',
        description: 'Cache public HTML responses at the edge.',
        name: 'ssr_cache',
        size: 'sm',
        testId: 'ssr-switch',
      }),
    );

    const control = view.container.querySelector<HTMLButtonElement>('[data-test-id="ssr-switch"]')!;
    expect(control.getAttribute('role')).toBe('switch');
    expect(control.getAttribute('aria-checked')).toBe('false');
    expect(control.getAttribute('data-state')).toBe('unchecked');
    expect(control.getAttribute('aria-labelledby')).toBeTruthy();
    expect(control.getAttribute('aria-describedby')).toBeTruthy();
    expect(view.container.querySelector<HTMLInputElement>('input[name="ssr_cache"]')?.value).toBe('false');

    act(() => {
      control.click();
    });
    expect(onCheckedChange).toHaveBeenCalledWith(true);

    view.rerender(
      createElement(Switch, {
        checked: true,
        onCheckedChange,
        ariaLabel: 'Standalone switch',
        name: 'ssr_cache',
        disabled: true,
        testId: 'ssr-switch',
      }),
    );
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(control.getAttribute('aria-label')).toBe('Standalone switch');
    expect(control.getAttribute('aria-labelledby')).toBeNull();
    expect(control.disabled).toBe(true);
    expect(view.container.querySelector<HTMLInputElement>('input[name="ssr_cache"]')?.value).toBe('true');

    onCheckedChange.mockClear();
    act(() => {
      control.click();
    });
    expect(onCheckedChange).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('Checkbox', () => {
  it('supports checked, indeterminate (aria-checked="mixed"), label/description, and change callback', () => {
    const onCheckedChange = vi.fn();
    const view = mount(
      createElement(Checkbox, {
        checked: false,
        indeterminate: true,
        onCheckedChange,
        label: 'Select all pages',
        description: '3 of 8 pages selected',
        name: 'select_all',
        value: 'all',
        testId: 'select-all',
      }),
    );

    const input = view.container.querySelector<HTMLInputElement>('[data-test-id="select-all"]')!;
    expect(input.type).toBe('checkbox');
    expect(input.indeterminate).toBe(true);
    expect(input.getAttribute('aria-checked')).toBe('mixed');
    expect(input.getAttribute('aria-describedby')).toBeTruthy();

    act(() => {
      input.click();
    });
    expect(onCheckedChange).toHaveBeenCalledWith(true);

    view.rerender(
      createElement(Checkbox, {
        checked: true,
        indeterminate: false,
        onCheckedChange,
        ariaLabel: 'Row checkbox',
        disabled: true,
        testId: 'select-all',
      }),
    );
    expect(input.indeterminate).toBe(false);
    expect(input.getAttribute('aria-checked')).toBe('true');
    expect(input.disabled).toBe(true);
    expect(view.container.querySelector('.dui-checkbox__box--checked')).toBeTruthy();
    view.unmount();
  });
});

describe('FieldRow', () => {
  it('renders vertical and horizontal layouts with label, required marker, actions, description, and error alert', () => {
    const view = mount(
      createElement(
        FieldRow,
        {
          label: 'Subdomain',
          htmlFor: 'sub-input',
          description: 'Lowercase letters, digits, and hyphens.',
          error: 'Already taken',
          required: true,
          actions: createElement('span', { 'data-test-id': 'field-action' }, 'Check'),
          testId: 'subdomain-row',
        },
        createElement('input', { id: 'sub-input' }),
      ),
    );

    const row = view.container.querySelector('[data-test-id="subdomain-row"]');
    expect(row?.className).toContain('dui-field-row--invalid');
    expect(row?.querySelector('label')?.getAttribute('for')).toBe('sub-input');
    expect(row?.querySelector('.dui-field-row__required')?.textContent).toBe('*');
    expect(row?.querySelector('[data-test-id="field-action"]')?.textContent).toBe('Check');
    expect(row?.querySelector('.dui-field-row__desc')?.textContent).toContain('Lowercase');
    expect(row?.querySelector('[role="alert"]')?.textContent).toBe('Already taken');

    view.rerender(
      createElement(
        FieldRow,
        {
          label: 'TTL',
          layout: 'horizontal',
          description: 'Seconds before reassignment.',
          testId: 'subdomain-row',
        },
        createElement('input', { id: 'ttl-input' }),
      ),
    );
    expect(row?.className).toContain('dui-field-row--horizontal');
    expect(row?.querySelector('.dui-field-row__meta .dui-field-row__desc')?.textContent).toBe('Seconds before reassignment.');
    expect(row?.querySelector('[role="alert"]')).toBeNull();
    view.unmount();
  });
});

describe('CopyButton', () => {
  it('copies text via injected writer, shows "Copied!" status, and resets after timeout', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const onCopy = vi.fn();

    const view = mount(
      createElement(CopyButton, {
        value: 'https://shop.mosetta.dev',
        label: 'Copy URL',
        copiedLabel: 'Copied!',
        timeoutMs: 1200,
        writeText,
        onCopy,
        testId: 'copy-url',
      }),
    );

    const button = view.container.querySelector<HTMLButtonElement>('[data-test-id="copy-url"]')!;
    expect(button.textContent).toContain('Copy URL');
    expect(button.getAttribute('data-copied')).toBe('false');

    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('https://shop.mosetta.dev');
    expect(onCopy).toHaveBeenCalledWith(true);
    expect(button.getAttribute('data-copied')).toBe('true');
    expect(button.className).toContain('dui-copy-btn--copied');
    expect(button.querySelector('[role="status"]')?.textContent).toBe('Copied!');

    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(button.getAttribute('data-copied')).toBe('false');
    view.unmount();
  });

  it('handles writer failure cleanly and falls back to execCommand when clipboard API is absent', async () => {
    const failingWriter = vi.fn().mockRejectedValue(new Error('denied'));
    const onCopy = vi.fn();
    const view = mount(
      createElement(CopyButton, {
        value: 'secret-token',
        iconOnly: true,
        size: 'md',
        variant: 'ghost',
        writeText: failingWriter,
        onCopy,
        testId: 'copy-fail',
      }),
    );

    const button = view.container.querySelector<HTMLButtonElement>('[data-test-id="copy-fail"]')!;
    expect(button.className).toContain('dui-copy-btn--icon');
    expect(button.className).toContain('dui-copy-btn--ghost');

    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(onCopy).toHaveBeenCalledWith(false);
    expect(button.getAttribute('data-copied')).toBe('false');

    // Fallback to document.execCommand when no writeText prop and no navigator.clipboard
    const execSpy = vi.fn().mockReturnValue(true);
    (document as unknown as { execCommand: (cmd: string) => boolean }).execCommand = execSpy;
    const onFallback = vi.fn();
    view.rerender(
      createElement(CopyButton, {
        value: 'fallback-text',
        onCopy: onFallback,
        testId: 'copy-fail',
      }),
    );

    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(execSpy).toHaveBeenCalledWith('copy');
    expect(onFallback).toHaveBeenCalledWith(true);
    expect(button.getAttribute('data-copied')).toBe('true');
    view.unmount();
  });
});

describe('PM-0090 granular CSS slices contract', () => {
  const SLICES = [
    'icon-button.css',
    'search-input.css',
    'switch.css',
    'checkbox.css',
    'field-row.css',
    'page-header.css',
    'section-card.css',
    'empty-state.css',
    'loading-skeleton.css',
    'badge.css',
    'tabs.css',
    'data-table.css',
    'copy-button.css',
  ] as const;

  it('exports every new slice in package.json, uses strictly .dui-* classes, and never auto-imports CSS from src/ui.ts', () => {
    const pkgPath = fileURLToPath(new NodeURL('../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { exports: Record<string, string> };
    const uiEntry = readFileSync(fileURLToPath(new NodeURL('../src/ui.ts', import.meta.url)), 'utf8');
    expect(uiEntry).not.toMatch(/^\s*import\s+.*\.css['"]/m);

    for (const slice of SLICES) {
      expect(pkg.exports[`./${slice}`]).toBe(`./css/${slice}`);
      const cssPath = fileURLToPath(new NodeURL(`../css/${slice}`, import.meta.url));
      const css = readFileSync(cssPath, 'utf8');
      expect(css).toMatch(/\.dui-/);
      expect(css).not.toMatch(/\.nc-/);
      expect(css).not.toMatch(/(^|[}\n])\s*(html|body|:root|:host)[\s{,]/);
    }
  });
});
