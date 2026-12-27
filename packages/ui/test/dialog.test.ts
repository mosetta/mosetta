// @vitest-environment jsdom
import fs from 'node:fs';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialog, Modal } from '../src/ui';
import type { TModalSize } from '../src/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function readRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`Missing CSS rule for ${selector}`);
  return match[1];
}

describe('Modal and ConfirmDialog layout contract', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('defaults Modal to md and applies sm, md, lg size classes and data-size attributes', () => {
    const onClose = vi.fn();

    act(() => {
      root.render(createElement(Modal, {
        open: true,
        title: 'Default modal',
        testId: 'modal-default',
        onClose,
        children: createElement('p', null, 'Body'),
      }));
    });
    const defaultDialog = document.querySelector<HTMLElement>('[data-test-id="modal-default"]')!;
    expect(defaultDialog.className).toContain('nc-dialog');
    expect(defaultDialog.className).toContain('nc-dialog--md');
    expect(defaultDialog.dataset.size).toBe('md');

    const sizes: readonly TModalSize[] = ['sm', 'md', 'lg'];
    for (const size of sizes) {
      act(() => {
        root.render(createElement(Modal, {
          open: true,
          title: `Size ${size}`,
          size,
          testId: `modal-${size}`,
          onClose,
          children: createElement('p', null, 'Content'),
        }));
      });
      const dialog = document.querySelector<HTMLElement>(`[data-test-id="modal-${size}"]`)!;
      expect(dialog.className).toContain(`nc-dialog--${size}`);
      expect(dialog.dataset.size).toBe(size);
    }
  });

  it('defaults ConfirmDialog to sm with alertdialog role and omits empty body when neither children nor error are passed', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    act(() => {
      root.render(createElement(ConfirmDialog, {
        open: true,
        title: 'Delete role',
        description: 'This cannot be undone.',
        confirmLabel: 'Delete',
        testId: 'confirm-size',
        onConfirm,
        onCancel,
      }));
    });

    const dialog = document.querySelector<HTMLElement>('[data-test-id="confirm-size"]')!;
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.className).toContain('nc-dialog--sm');
    expect(dialog.dataset.size).toBe('sm');
    expect(dialog.querySelector('.nc-dialog__desc')?.textContent).toBe('This cannot be undone.');
    expect(dialog.querySelector('.nc-dialog__body')).toBeNull();
    expect(dialog.querySelector('.nc-dialog__footer')).not.toBeNull();

    act(() => {
      root.render(createElement(ConfirmDialog, {
        open: true,
        title: 'Delete role',
        confirmLabel: 'Delete',
        error: 'Permission denied',
        testId: 'confirm-size',
        onConfirm,
        onCancel,
      }));
    });
    expect(dialog.querySelector('.nc-dialog__body .nc-dialog__error')?.textContent).toBe('Permission denied');
  });

  it('renders header, description, scrollable body, and footer in flex column order and only closes on direct backdrop click', () => {
    const onClose = vi.fn();

    act(() => {
      root.render(createElement(Modal, {
        open: true,
        title: 'Manage roles',
        description: 'Assign capabilities to this role.',
        size: 'lg',
        testId: 'roles-modal',
        onClose,
        footer: createElement('button', { type: 'button' }, 'Save'),
        children: createElement('div', { 'data-test-id': 'roles-table' }, 'Table rows'),
      }));
    });

    const dialog = document.querySelector<HTMLElement>('[data-test-id="roles-modal"]')!;
    const childClasses = Array.from(dialog.children).map((el) => el.className);
    expect(childClasses).toEqual([
      'nc-dialog__header',
      'nc-dialog__desc',
      'nc-dialog__body',
      'nc-dialog__footer',
    ]);
    expect(dialog.querySelector('.nc-dialog__header .nc-dialog__title')?.textContent).toBe('Manage roles');
    expect(dialog.querySelector('.nc-dialog__body [data-test-id="roles-table"]')).not.toBeNull();
    expect(dialog.querySelector('.nc-dialog__footer button')?.textContent).toBe('Save');

    // Pointer down inside the dialog followed by click on backdrop must NOT close.
    const backdrop = document.querySelector<HTMLElement>('[data-test-id="roles-modal-backdrop"]')!;
    act(() => {
      dialog.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Direct pointerdown + click on backdrop closes.
    act(() => {
      backdrop.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('enforces physical viewport margins, fixed header/footer, scrollable body, width presets, and unified surface in dialog.css', () => {
    const cssPath = fileURLToPath(new NodeURL('../css/dialog.css', import.meta.url));
    const css = fs.readFileSync(cssPath, 'utf8');

    const backdrop = readRuleBlock(css, '.nc-dialog-backdrop');
    expect(backdrop).toContain('position: fixed');
    expect(backdrop).toContain('box-sizing: border-box');
    expect(backdrop).toContain('padding: clamp(24px, 4vh, 48px) 24px');

    const dialog = readRuleBlock(css, '.nc-dialog');
    expect(dialog).toContain('box-sizing: border-box');
    expect(dialog).toContain('max-width: calc(100vw - 48px)');
    expect(dialog).toContain('max-height: calc(100dvh - clamp(48px, 8vh, 96px))');
    expect(dialog).toContain('overflow: hidden');
    expect(dialog).toContain('display: flex');
    expect(dialog).toContain('flex-direction: column');
    expect(dialog).toContain('background: var(--nc-surface, var(--dui-card))');

    expect(readRuleBlock(css, '.nc-dialog--sm')).toContain('width: min(480px, 100%)');
    expect(readRuleBlock(css, '.nc-dialog--md')).toContain('width: min(640px, 100%)');
    expect(readRuleBlock(css, '.nc-dialog--lg')).toContain('width: min(800px, 100%)');

    const header = readRuleBlock(css, '.nc-dialog__header');
    expect(header).toContain('flex: 0 0 auto');
    expect(header).toContain('background: inherit');

    const body = readRuleBlock(css, '.nc-dialog__body');
    expect(body).toContain('flex: 1 1 auto');
    expect(body).toContain('min-height: 0');
    expect(body).toContain('overflow-y: auto');
    expect(body).toContain('background: inherit');

    const footer = readRuleBlock(css, '.nc-dialog__footer');
    expect(footer).toContain('flex: 0 0 auto');
    expect(footer).toContain('background: inherit');
  });
});
