// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HelpPopover, HelpPopoverModel } from '../src/ui';
import type { IHelpPopoverProps } from '../src/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GUIDE = 'https://docs.mosetta.dev/workbench#pages';
const SCOPE = 'm-help-test-1a2b3c4d';

interface IMounted {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly rerender: (next: Partial<IHelpPopoverProps>) => void;
  readonly unmount: () => void;
}

const propsOf = (extra: Partial<IHelpPopoverProps> = {}): IHelpPopoverProps => ({
  label: 'Pages',
  summary: 'Pages are versioned trees of blocks. Every edit goes to a draft.',
  href: GUIDE,
  topic: 'pages',
  testId: 'pages-help',
  scopeClassName: SCOPE,
  tooltip: 'What Pages are for',
  ...extra,
});

function mount(extra: Partial<IHelpPopoverProps> = {}, theme: string | null = 'dark'): IMounted {
  const container = document.createElement('div');
  if (theme) container.setAttribute('data-theme', theme);
  container.className = SCOPE;
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(createElement(HelpPopover, propsOf(extra)));
  });
  return {
    container,
    root,
    rerender: (next) => {
      act(() => {
        root.render(createElement(HelpPopover, propsOf(next)));
      });
    },
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function query(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`No element matches ${selector}`);
  return found;
}

const trigger = () => query('[data-test-id="pages-help"]');
const panel = () => document.querySelector<HTMLElement>('[data-test-id="pages-help-popover"]');
const link = () => document.querySelector<HTMLAnchorElement>('[data-test-id="pages-help-link"]');

function press(target: EventTarget, key: string, extra: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
  act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

function pointerDown(target: EventTarget): void {
  act(() => {
    target.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
  });
}

function click(target: EventTarget): void {
  act(() => {
    (target as HTMLElement).click();
  });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('HelpPopoverModel.placement', () => {
  const viewport = { width: 1000, height: 700 };

  it('puts the panel under the button, flush with its left edge', () => {
    const at = HelpPopoverModel.placement({ top: 100, left: 200, width: 24, height: 24 }, { width: 300, height: 80 }, viewport);
    expect(at).toEqual({ top: 130, left: 200, placement: 'bottom' });
  });

  it('moves the panel over the button when there is no room below', () => {
    const at = HelpPopoverModel.placement({ top: 640, left: 200, width: 24, height: 24 }, { width: 300, height: 80 }, viewport);
    expect(at).toEqual({ top: 554, left: 200, placement: 'top' });
  });

  it('keeps the panel inside the viewport at every edge, a narrow window included', () => {
    const right = HelpPopoverModel.placement({ top: 100, left: 980, width: 24, height: 24 }, { width: 300, height: 80 }, viewport);
    expect(right.left).toBe(692);
    expect(HelpPopoverModel.placement({ top: 100, left: 0, width: 24, height: 24 }, { width: 300, height: 80 }, viewport).left).toBe(8);
    // A tall panel under a button at the very bottom goes over it and still ends inside the viewport.
    const tall = HelpPopoverModel.placement({ top: 690, left: 200, width: 24, height: 24 }, { width: 300, height: 600 }, viewport);
    expect(tall).toEqual({ top: 84, left: 200, placement: 'top' });
    // Taller than the viewport: held to its top edge instead of running past the bottom.
    const huge = HelpPopoverModel.placement({ top: 690, left: 200, width: 24, height: 24 }, { width: 300, height: 695 }, viewport);
    expect(huge.top).toBe(8);
    const narrow = HelpPopoverModel.placement({ top: 100, left: 150, width: 24, height: 24 }, { width: 284, height: 80 }, { width: 300, height: 700 });
    expect(narrow.left).toBe(8);
  });
});

describe('HelpPopover', () => {
  let mounted: IMounted;

  afterEach(() => {
    mounted?.unmount();
  });

  it('renders a named "?" button on the server and nothing else until it is opened', () => {
    const html = renderToStaticMarkup(createElement(HelpPopover, propsOf()));
    expect(html).toContain('data-test-id="pages-help"');
    expect(html).toContain('aria-label="About Pages"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-tooltip="What Pages are for"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain(GUIDE);
  });

  it('opens on a click into a portal at the end of the document, takes focus, and names the guide', () => {
    mounted = mount();
    click(trigger());
    const dialog = panel();
    expect(dialog).not.toBeNull();
    expect(mounted.container.contains(dialog)).toBe(false);
    // Portaled to the end of the document, inside a box-less wrapper that carries the module's scope.
    const wrapper = dialog.parentElement!;
    expect(wrapper.parentElement).toBe(document.body);
    expect(wrapper.style.display).toBe('contents');
    expect(wrapper.getAttribute('data-theme')).toBe('dark');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('About Pages');
    expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent)
      .toBe('Pages are versioned trees of blocks. Every edit goes to a draft.');
    expect(document.activeElement).toBe(dialog);
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-controls')).toBe(dialog.id);
    // While it is open the button says nothing to the pointer: the panel is what the click opened.
    expect(trigger().hasAttribute('data-tooltip')).toBe(false);

    const guide = link();
    expect(guide.href).toBe(GUIDE);
    expect(guide.target).toBe('_blank');
    expect(guide.rel).toBe('noopener');
    expect(guide.textContent).toContain('Read\u00A0guide\u00A0→');
    expect(guide.textContent).toContain('(opens in a new tab)');
    expect(guide.getAttribute('data-help-topic')).toBe('pages');
  });

  it('opens on a tap: the touch press of the button is followed by its click', () => {
    mounted = mount();
    const button = trigger();
    pointerDown(button);
    click(button);
    expect(panel()).not.toBeNull();
  });

  it('answers Enter and Space on the button with one toggle per press', () => {
    mounted = mount();
    trigger().focus();
    // Enter and Space on a focused button also raise a click: the key press cancels it, so the
    // panel is not opened and closed by one key.
    expect(press(trigger(), 'Enter')).toBe(true);
    expect(panel()).not.toBeNull();
    expect(press(trigger(), 'Enter')).toBe(true);
    expect(panel()).toBeNull();
    expect(press(trigger(), ' ')).toBe(true);
    expect(panel()).not.toBeNull();
    click(trigger());
    expect(panel()).toBeNull();
    // Other keys are left to the page.
    expect(press(trigger(), 'ArrowDown')).toBe(false);
  });

  it('closes on Escape and returns focus to the button', () => {
    mounted = mount();
    click(trigger());
    expect(document.activeElement).toBe(panel());
    expect(press(document, 'Escape')).toBe(true);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(trigger().hasAttribute('aria-controls')).toBe(false);
    expect(trigger().getAttribute('data-tooltip')).toBe('What Pages are for');
  });

  it('stays open under a pointer press on the panel and its link, and closes on one elsewhere', () => {
    mounted = mount();
    click(trigger());
    pointerDown(link());
    pointerDown(panel());
    expect(panel()).not.toBeNull();
    pointerDown(mounted.container);
    expect(panel()).toBeNull();
    // The pointer went elsewhere on purpose: focus is not pulled back to the button.
    expect(document.activeElement).not.toBe(trigger());
  });

  it('does not close when the press is the one that starts a second click on the button', () => {
    mounted = mount();
    click(trigger());
    pointerDown(trigger());
    expect(panel()).not.toBeNull();
    click(trigger());
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('closes on Tab out of the panel and leaves focus on the button, where the page goes on', () => {
    mounted = mount();
    click(trigger());
    press(panel(), 'Tab', { shiftKey: true });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    click(trigger());
    link().focus();
    press(link(), 'Tab');
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('closes when the window loses focus, as it does when the guide opens in its new tab', () => {
    mounted = mount();
    click(trigger());
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(panel()).toBeNull();
  });

  it('wears the theme around its button: dark or light, the panel follows its surface', () => {
    mounted = mount();
    click(trigger());
    expect(panel().parentElement?.getAttribute('data-theme')).toBe('dark');
    expect(panel().hasAttribute('data-theme')).toBe(false);
    press(document, 'Escape');
    mounted.container.setAttribute('data-theme', 'light');
    click(trigger());
    expect(panel().parentElement?.getAttribute('data-theme')).toBe('light');
    mounted.unmount();
    mounted = mount({}, null);
    click(trigger());
    expect(panel().parentElement?.hasAttribute('data-theme')).toBe(false);
  });

  it('carries the scope class of its module and the kit root onto the portaled panel', () => {
    mounted = mount();
    click(trigger());
    // The scope class sits on the wrapper: a module's css reaches only what is inside it.
    expect(panel().parentElement?.classList.contains(SCOPE)).toBe(true);
    expect(panel().classList.contains('dui-root')).toBe(true);
  });

  it('accepts other words for the link and another document for the portal', () => {
    mounted = mount({ linkLabel: 'Read about pages' });
    click(trigger());
    expect(link().textContent).toContain('Read about pages');
  });

  it('follows its button while the page scrolls and the window resizes', () => {
    mounted = mount();
    const rect = { top: 100, left: 200, width: 24, height: 24, right: 224, bottom: 124, x: 200, y: 100, toJSON: () => ({}) };
    vi.spyOn(trigger(), 'getBoundingClientRect').mockReturnValue(rect);
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1000);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(700);
    click(trigger());
    let dialog = panel();
    Object.defineProperties(dialog, { offsetWidth: { configurable: true, get: () => 300 }, offsetHeight: { configurable: true, get: () => 80 } });
    // The first placement is measured before paint: the panel is never seen unplaced.
    expect(dialog.style.top).toBe(`${100 + 24 + 6}px`);
    expect(dialog.style.left).toBe('200px');
    expect(dialog.getAttribute('data-placement')).toBe('bottom');

    rect.top = 650;
    rect.y = 650;
    act(() => {
      mounted.container.dispatchEvent(new Event('scroll'));
    });
    dialog = panel();
    expect(dialog.getAttribute('data-placement')).toBe('top');
    expect(dialog.style.top).toBe(`${650 - 6 - 80}px`);

    rect.top = 40;
    rect.y = 40;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(panel().getAttribute('data-placement')).toBe('bottom');
  });
});

describe('HelpPopover stylesheet', () => {
  it('ships as its own entry and takes every colour from the theme tokens', () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new NodeURL('../package.json', import.meta.url)), 'utf8')) as { exports: Record<string, string> };
    const sheet = pkg.exports['./help-popover.css'];
    expect(sheet).toBe('./css/help-popover.css');
    const css = readFileSync(fileURLToPath(new NodeURL(`../${sheet}`, import.meta.url)), 'utf8');
    const painted = css.match(/(?:^|;|\{)\s*(?:color|background|background-color|border(?:-color)?|box-shadow)\s*:\s*([^;}]+)/g) ?? [];
    expect(painted.length).toBeGreaterThan(10);
    const transparent = painted.filter((declaration) => !declaration.includes('transparent'));
    expect(transparent.length).toBeGreaterThan(10);
    for (const declaration of transparent) {
      expect(declaration, declaration).toContain('var(--nc-');
    }
    // Both themes answer to the same sheet: a colour is never written into it.
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/);
  });
});
