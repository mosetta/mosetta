// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import React, { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_THEME_COOKIE,
  PLATFORM_THEME_LEGACY_DOCS_KEY,
  PLATFORM_THEME_STORAGE_KEY,
  PlatformTheme,
  usePlatformTheme,
} from '../src/theme';
import type { IPlatformThemeState, TPlatformTheme } from '../src/theme';
import { ThemeToggle } from '../src/components/themeToggle';
import { Select } from '../src/components/select';
import type { ISelectOption } from '../src/components/select';
import { InlineField } from '../src/components/inlineField';
import { Composer } from '../src/components/composer';
import type { IComposerHandle } from '../src/components/composer';
import type { ISpeechEvent, ISpeechRecognition } from '../src/speechDictation';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mountElement(element: React.ReactElement): {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly rerender: (next: React.ReactElement) => void;
  readonly unmount: () => void;
} {
  const container = document.createElement('div');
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
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function clearThemeStorage(): void {
  document.cookie = `${PLATFORM_THEME_COOKIE}=; Path=/; Max-Age=0`;
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = '';
}

describe('PlatformTheme controller and usePlatformTheme hook', () => {
  beforeEach(() => {
    clearThemeStorage();
  });

  afterEach(() => {
    clearThemeStorage();
    vi.restoreAllMocks();
  });

  it('keeps the inline NovaContour stylesheet in sync with the platform stylesheet', () => {
    const script = fileURLToPath(new NodeURL('../scripts/buildPlatformTheme.mjs', import.meta.url));
    expect(() => execFileSync(process.execPath, [script, '--check'])).not.toThrow();
  });

  it('parses theme values, computes parent cookie domains, and builds cookie strings', () => {
    expect(PlatformTheme.parse('dark')).toBe('dark');
    expect(PlatformTheme.parse('light')).toBe('light');
    expect(PlatformTheme.parse('auto')).toBeNull();
    expect(PlatformTheme.parse(null)).toBeNull();

    expect(PlatformTheme.cookieDomainFor('mosetta.org')).toBe('.mosetta.org');
    expect(PlatformTheme.cookieDomainFor('cabinet.mosetta.dev.')).toBe('.mosetta.dev');
    expect(PlatformTheme.cookieDomainFor('app.mosetta.link')).toBe('.mosetta.link');
    expect(PlatformTheme.cookieDomainFor('localhost')).toBeNull();
    expect(PlatformTheme.cookieDomainFor('   ')).toBeNull();

    expect(PlatformTheme.buildCookieString('light', 'cabinet.mosetta.dev', true))
      .toBe('mosetta_theme=light; Path=/; Max-Age=31536000; SameSite=Lax; Domain=.mosetta.dev; Secure');
    expect(PlatformTheme.buildCookieString('dark', 'localhost', false))
      .toBe('mosetta_theme=dark; Path=/; Max-Age=31536000; SameSite=Lax');
  });

  it('reads cookies, falls back to primary and legacy localStorage keys, and resolves precedence', () => {
    expect(PlatformTheme.readCookie('foo=bar; mosetta_theme=light; other=1')).toBe('light');
    expect(PlatformTheme.readCookie('malformed; mosetta_theme=invalid')).toBeNull();
    expect(PlatformTheme.readCookie('')).toBeNull();

    expect(PlatformTheme.resolve('dark')).toBe('dark');

    window.localStorage.setItem(PLATFORM_THEME_LEGACY_DOCS_KEY, 'light');
    expect(PlatformTheme.readStorage()).toBe('light');
    expect(PlatformTheme.resolve('dark')).toBe('light');

    window.localStorage.setItem(PLATFORM_THEME_STORAGE_KEY, 'dark');
    expect(PlatformTheme.readStorage()).toBe('dark');

    document.cookie = `${PLATFORM_THEME_COOKIE}=light; Path=/`;
    expect(PlatformTheme.readCookie()).toBe('light');
    expect(PlatformTheme.resolve('dark')).toBe('light');
  });

  it('writes theme to DOM, cookie, localStorage, notifies subscribers, and listens to storage events', () => {
    const seen: TPlatformTheme[] = [];
    const unsubscribe = PlatformTheme.subscribe((next) => seen.push(next));

    PlatformTheme.write('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
    expect(window.localStorage.getItem(PLATFORM_THEME_STORAGE_KEY)).toBe('light');
    expect(seen).toEqual(['light']);

    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated', newValue: 'dark' }));
    window.dispatchEvent(new StorageEvent('storage', { key: PLATFORM_THEME_STORAGE_KEY, newValue: 'invalid' }));
    window.dispatchEvent(new StorageEvent('storage', { key: PLATFORM_THEME_STORAGE_KEY, newValue: 'dark' }));
    expect(seen).toEqual(['light', 'dark']);

    unsubscribe();
    PlatformTheme.write('light');
    expect(seen).toEqual(['light', 'dark']);
  });

  it('produces an executable anti-FOUC bootstrapScript and syncs usePlatformTheme hook state', () => {
    const script = PlatformTheme.bootstrapScript();
    expect(script).toContain(PLATFORM_THEME_COOKIE);
    expect(script).toContain(PLATFORM_THEME_STORAGE_KEY);
    expect(script).toContain(PLATFORM_THEME_LEGACY_DOCS_KEY);

    let latest: IPlatformThemeState | null = null;
    function Probe(): React.ReactElement {
      latest = usePlatformTheme('dark');
      return React.createElement('span', { 'data-theme': latest.theme }, latest.theme);
    }

    const mounted = mountElement(React.createElement(Probe));
    try {
      expect(latest!.theme).toBe('dark');
      act(() => {
        latest!.toggleTheme();
      });
      expect(latest!.theme).toBe('light');
      expect(document.documentElement.dataset.theme).toBe('light');

      act(() => {
        latest!.setTheme('dark');
      });
      expect(latest!.theme).toBe('dark');

      act(() => {
        PlatformTheme.write('light');
      });
      expect(latest!.theme).toBe('light');
    } finally {
      mounted.unmount();
    }
  });
});

describe('ThemeToggle component', () => {
  it('renders dark and light states with proper aria attributes and invokes onToggle', () => {
    const onToggle = vi.fn();
    const mounted = mountElement(React.createElement(ThemeToggle, {
      theme: 'dark',
      onToggle,
      className: 'extra',
      testId: 'my-toggle',
    }));
    try {
      const btn = mounted.container.querySelector('button')!;
      expect(btn.getAttribute('data-test-id')).toBe('my-toggle');
      expect(btn.getAttribute('aria-label')).toBe('Switch to light theme');
      expect(btn.getAttribute('aria-pressed')).toBe('false');
      expect(btn.className).toContain('nc-theme-toggle');
      expect(btn.className).toContain('extra');

      act(() => {
        btn.click();
      });
      expect(onToggle).toHaveBeenCalledTimes(1);

      mounted.rerender(React.createElement(ThemeToggle, {
        theme: 'light',
        onToggle,
        tooltip: 'Custom tip',
      }));
      const updated = mounted.container.querySelector('button')!;
      expect(updated.getAttribute('aria-label')).toBe('Switch to dark theme');
      expect(updated.getAttribute('aria-pressed')).toBe('true');
      expect(updated.getAttribute('data-tooltip')).toBe('Custom tip');
    } finally {
      mounted.unmount();
    }
  });
});

describe('Select component', () => {
  const options: readonly ISelectOption[] = [
    { value: 'alpha', label: 'Alpha' },
    { value: 'beta', label: 'Beta', disabled: true },
    { value: 'gamma', label: 'Gamma' },
    { value: 'delta', label: 'Delta' },
  ];

  it('opens menu in portal, selects enabled options, ignores disabled ones, and closes on outside pointerdown', () => {
    const onChange = vi.fn();
    const mounted = mountElement(React.createElement(Select, {
      options,
      value: '',
      name: 'plan',
      placeholder: 'Pick one',
      onChange,
    }));
    try {
      const hidden = mounted.container.querySelector('input[type="hidden"]') as HTMLInputElement;
      expect(hidden.name).toBe('plan');
      const trigger = mounted.container.querySelector('button')!;
      expect(trigger.textContent).toContain('Pick one');

      act(() => {
        trigger.click();
      });
      const menuOptions = Array.from(document.body.querySelectorAll('[role="option"]'));
      expect(menuOptions).toHaveLength(4);

      // Clicking disabled option does nothing.
      act(() => {
        (menuOptions[1] as HTMLElement).click();
      });
      expect(onChange).not.toHaveBeenCalled();

      // Clicking enabled option commits and closes.
      act(() => {
        (menuOptions[2] as HTMLElement).click();
      });
      expect(onChange).toHaveBeenCalledWith('gamma');
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();

      // Re-open and close via outside pointerdown.
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
      act(() => {
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it('supports keyboard navigation, closed and open typeahead, and searchable filtering', () => {
    const onChange = vi.fn();
    const mounted = mountElement(React.createElement(Select, {
      options,
      value: 'alpha',
      onChange,
    }));
    try {
      const trigger = mounted.container.querySelector('button')!;

      // Closed typeahead jumps directly to 'delta'.
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
      });
      expect(onChange).toHaveBeenCalledWith('delta');

      // Open via ArrowDown, navigate with ArrowDown / Home / End, commit with Enter.
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
      expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();

      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      });
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      });
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
      // Active index skipped disabled 'beta' to land on 'gamma'.
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(onChange).toHaveBeenCalledWith('gamma');

      // Re-open and close with Escape.
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      });
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true }));
      });
      act(() => {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();

      // Searchable mode filters options and handles search keyboard navigation.
      mounted.rerender(React.createElement(Select, {
        options,
        value: 'alpha',
        searchable: true,
        emptyLabel: 'Nothing found',
        onChange,
      }));
      act(() => {
        trigger.click();
      });
      const searchInput = document.body.querySelector('input:not([type="hidden"])') as HTMLInputElement;
      expect(searchInput).not.toBeNull();
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(searchInput, 'zzz');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(document.body.textContent).toContain('Nothing found');

      act(() => {
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});

describe('InlineField component', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wraps selected text with bold, italic, and link marks, respects cancelled link prompt, and handles ResizeObserver', () => {
    const observed: { callback: () => void; disconnected: boolean } = { callback: () => {}, disconnected: false };
    class FakeResizeObserver {
      constructor(cb: () => void) {
        observed.callback = cb;
      }

      observe(): void {}

      disconnect(): void {
        observed.disconnected = true;
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    const onValueChange = vi.fn();
    let hrefReply: string | null = ' https://mosetta.dev ';
    const mounted = mountElement(React.createElement(InlineField, {
      value: 'hello world',
      onValueChange,
      focusOnMount: true,
      askHref: () => hrefReply,
      minRows: 4,
    }));

    try {
      const textarea = mounted.container.querySelector('textarea')!;
      expect(textarea.rows).toBe(4);
      textarea.setSelectionRange(0, 5);

      const boldBtn = mounted.container.querySelector('[data-inline-mark="bold"]') as HTMLButtonElement;
      const italicBtn = mounted.container.querySelector('[data-inline-mark="italic"]') as HTMLButtonElement;
      const linkBtn = mounted.container.querySelector('[data-inline-mark="link"]') as HTMLButtonElement;

      act(() => {
        boldBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        boldBtn.click();
      });
      expect(onValueChange).toHaveBeenLastCalledWith('**hello** world');
      expect(textarea.selectionStart).toBe(9);

      textarea.setSelectionRange(0, 5);
      act(() => {
        italicBtn.click();
      });
      expect(onValueChange).toHaveBeenLastCalledWith('*hello* world');

      textarea.setSelectionRange(0, 5);
      act(() => {
        linkBtn.click();
      });
      expect(onValueChange).toHaveBeenLastCalledWith('[hello](https://mosetta.dev) world');

      // Cancelled link prompt does not call onValueChange.
      const callsBefore = onValueChange.mock.calls.length;
      hrefReply = null;
      act(() => {
        linkBtn.click();
      });
      expect(onValueChange.mock.calls.length).toBe(callsBefore);

      // Trigger ResizeObserver callback with unchanged and changed clientWidth.
      observed.callback();
      Object.defineProperty(textarea, 'clientWidth', { configurable: true, value: 320 });
      observed.callback();
    } finally {
      mounted.unmount();
      expect(observed.disconnected).toBe(true);
      vi.unstubAllGlobals();
    }
  });
});

describe('Composer component and useDictation browser wiring', () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    delete (window as unknown as Record<string, unknown>).MediaRecorder;
    vi.restoreAllMocks();
  });

  it('handles typing, Enter submit vs Shift+Enter newline, imperative handle, and Web Speech dictation', async () => {
    const instances: (ISpeechRecognition & { started: boolean; stopped: boolean; aborted: boolean })[] = [];
    class FakeSpeechRecognition implements ISpeechRecognition {
      lang = '';

      continuous = false;

      interimResults = false;

      onresult: ((event: ISpeechEvent) => void) | null = null;

      onerror: ((event: { readonly error: string }) => void) | null = null;

      onaudiostart: (() => void) | null = null;

      onend: (() => void) | null = null;

      started = false;

      stopped = false;

      aborted = false;

      constructor() {
        instances.push(this);
      }

      start(): void {
        this.started = true;
      }

      stop(): void {
        this.stopped = true;
      }

      abort(): void {
        this.aborted = true;
        this.onend?.();
      }
    }
    (window as unknown as Record<string, unknown>).SpeechRecognition = FakeSpeechRecognition;

    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const onDictating = vi.fn();
    const ref = createRef<IComposerHandle>();

    const mounted = mountElement(React.createElement(Composer, {
      ref,
      value: 'Hello',
      onChange,
      onSubmit,
      onDictating,
      size: 'roomy',
      testId: 'chat',
      placeholder: 'Type here',
      actions: React.createElement('button', { type: 'button' }, 'Send'),
    }));

    try {
      const textarea = mounted.container.querySelector('textarea')!;
      expect(textarea.getAttribute('data-test-id')).toBe('chat');
      expect(textarea.rows).toBe(5);

      // Enter submits; Shift+Enter does not.
      act(() => {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);

      act(() => {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);

      // Imperative handle focus & finish when idle.
      ref.current!.focus();
      expect(document.activeElement).toBe(textarea);
      expect(await ref.current!.finish()).toBe('Hello');

      // Mic button toggles SpeechRecognition and reports dictating state.
      const micBtn = mounted.container.querySelector('[data-test-id="chat-mic"]') as HTMLButtonElement;
      expect(micBtn).not.toBeNull();
      await act(async () => {
        micBtn.click();
        await Promise.resolve();
      });
      expect(instances).toHaveLength(1);
      expect(instances[0].started).toBe(true);
      act(() => {
        instances[0].onaudiostart?.();
      });
      expect(onDictating).toHaveBeenCalledWith(true);

      // Speech result appends transcript via onChange.
      act(() => {
        instances[0].onresult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: 'world' } }],
        });
      });
      expect(onChange).toHaveBeenCalledWith('Hello world');

      // Error event renders alert banner.
      act(() => {
        instances[0].onerror?.({ error: 'network' });
      });
      expect(mounted.container.querySelector('[role="alert"]')?.textContent).toBeTruthy();

      // Language switch button cycles language.
      const langBtn = mounted.container.querySelector<HTMLButtonElement>('.dui-composer__lang');
      if (langBtn) {
        act(() => {
          langBtn.click();
        });
      }
    } finally {
      mounted.unmount();
    }
  });

  it('uses RecordedDictationController when transcribe, MediaRecorder, and mediaDevices are available', async () => {
    const stopTrack = vi.fn();
    const recorders: FakeMediaRecorder[] = [];

    class FakeMediaRecorder {
      static isTypeSupported = () => true;

      state: 'inactive' | 'recording' = 'inactive';

      mimeType = 'audio/webm';

      ondataavailable: ((e: { data: Blob }) => void) | null = null;

      onstop: (() => void) | null = null;

      onerror: (() => void) | null = null;

      constructor() {
        recorders.push(this);
      }

      start(): void {
        this.state = 'recording';
      }

      stop(): void {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob(['audio-bytes'], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }

    (window as unknown as Record<string, unknown>).MediaRecorder = FakeMediaRecorder;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: stopTrack }] }),
      },
    });

    const onChange = vi.fn();
    const transcribe = vi.fn(() => Promise.resolve('dictated text'));
    const mounted = mountElement(React.createElement(Composer, {
      value: '',
      onChange,
      transcribe,
      testId: 'rec',
    }));

    try {
      const micBtn = mounted.container.querySelector('[data-test-id="rec-mic"]') as HTMLButtonElement;
      expect(micBtn).not.toBeNull();
      await act(async () => {
        micBtn.click();
        await Promise.resolve();
      });
      expect(recorders[0]?.state).toBe('recording');
      expect(mounted.container.querySelector('.dui-composer__clock')?.textContent).toBe('0:00');

      await act(async () => {
        micBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith('dictated text');
      expect(stopTrack).toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });
});
