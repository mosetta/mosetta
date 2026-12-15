// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfirmDialog, Modal, Select } from '../src/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Modal + Select interaction inside QuickPicker popover', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('prevents a second destructive operation or dismissal during a pending confirmation', () => {
    let calls = 0;
    let cancelled = 0;
    const render = (busy: boolean) => act(() => root.render(createElement(ConfirmDialog, {
      open: true, title: 'Remove site', confirmLabel: 'Remove', busy, busyLabel: 'Removing…',
      onConfirm: () => {
        calls++;
      },
      onCancel: () => {
        cancelled++;
      },
    })));
    const confirm = () => document.querySelector<HTMLButtonElement>('[data-test-id="confirm-dialog-confirm"]')!;
    render(false);
    act(() => confirm().click());
    render(true);
    expect(confirm().textContent).toBe('Removing…');
    act(() => {
      confirm().click();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect([calls, cancelled]).toEqual([1, 0]);
    render(false);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(cancelled).toBe(1);
  });

  it('keeps Move modal and parent QuickPicker open when clicking inputs or portaled Select options inside the modal', () => {
    let pickerClosed = 0;
    let modalClosed = 0;
    let pickedScope = 'common';

    function Harness() {
      const [open, setOpen] = useState(true);
      const [scope, setScope] = useState('common');
      const [name, setName] = useState('cli');
      return createElement(
        'div',
        { className: 'workbench__picker', 'data-test-id': 'workbench-picker' },
        createElement(Modal, {
          open,
          testId: 'pages-move-modal',
          title: 'Move or rename this page',
          onClose: () => {
            modalClosed += 1;
            setOpen(false);
          },
          children: createElement(
            'div',
            null,
            createElement(Select, {
              testId: 'pages-move-scope',
              ariaLabel: 'Destination scope',
              searchable: true,
              value: scope,
              options: [
                { value: 'common', label: 'Common' },
                { value: 'blog', label: 'Blog' },
              ],
              onChange: (next: string) => {
                pickedScope = next;
                setScope(next);
              },
            }),
            createElement('input', {
              'data-test-id': 'pages-move-name',
              value: name,
              onChange: (e: { target: { value: string } }) => setName(e.target.value),
            }),
          ),
        }),
      );
    }

    act(() => {
      root.render(createElement(Harness));
    });

    const pickerEl = document.querySelector('[data-test-id="workbench-picker"]') as Element;
    const onPointerDown = (e: Event): void => {
      const target = e.target as Element | null;
      if (target && (
        pickerEl.contains(target)
        || target.closest('[data-test-id="workbench-tab-new"], [data-nc-dialog], [data-select-menu], .pages-panel__modal-overlay')
      )) return;
      pickerClosed += 1;
    };
    document.addEventListener('pointerdown', onPointerDown, true);

    const nameInput = document.querySelector('[data-test-id="pages-move-name"]') as HTMLInputElement;
    expect(nameInput).not.toBeNull();

    act(() => {
      nameInput.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      nameInput.click();
    });
    expect(modalClosed).toBe(0);
    expect(pickerClosed).toBe(0);

    const selectTrigger = document.querySelector('[data-test-id="pages-move-scope"]') as HTMLButtonElement;
    act(() => {
      selectTrigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      selectTrigger.click();
    });
    const blogOpt = document.querySelector('[data-select-menu] [role="option"][data-value="blog"]') as HTMLElement;
    expect(blogOpt).not.toBeNull();
    act(() => {
      blogOpt.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      blogOpt.click();
    });
    expect(pickedScope).toBe('blog');
    expect(modalClosed).toBe(0);
    expect(pickerClosed).toBe(0);

    const backdrop = document.querySelector('[data-test-id="pages-move-modal-backdrop"]') as HTMLElement;
    act(() => {
      backdrop.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(modalClosed).toBe(1);
    expect(pickerClosed).toBe(0);

    document.removeEventListener('pointerdown', onPointerDown, true);
  });
});
