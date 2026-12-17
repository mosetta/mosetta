// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Badge,
  DataTable,
  DataTableModel,
  EmptyState,
  LoadingSkeleton,
  PageHeader,
  SectionCard,
  SegmentedControl,
  StatusPill,
  TabPanel,
  Tabs,
  TabsModel,
  type IDataTableColumn,
  type IDataTableSort,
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

function keyDown(target: EventTarget, key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('PageHeader', () => {
  it('renders heading, description, back link, meta, actions, and integrates HelpPopover', () => {
    const view = mount(
      createElement(PageHeader, {
        title: 'Experiments',
        description: 'Manage weighted rollouts and compare branch conversions.',
        back: createElement('a', { href: '/workbench' }, '←\u00A0Back'),
        meta: createElement(Badge, { tone: 'accent', testId: 'exp-count' }, '3 active'),
        actions: createElement('button', { type: 'button', 'data-test-id': 'new-exp' }, 'New experiment'),
        help: {
          label: 'Experiments',
          summary: 'Split traffic between branches safely.',
          href: 'https://docs.mosetta.dev/the-workbench#experiments',
          testId: 'exp-help',
        },
        testId: 'exp-header',
      }),
    );

    const header = view.container.querySelector('[data-test-id="exp-header"]')!;
    expect(header.querySelector('h1')?.textContent).toBe('Experiments');
    expect(header.querySelector('.dui-page-header__desc')?.textContent).toContain('weighted rollouts');
    expect(header.querySelector('[data-test-id="exp-count"]')?.textContent).toBe('3 active');
    expect(header.querySelector('[data-test-id="new-exp"]')?.textContent).toBe('New experiment');

    const helpBtn = header.querySelector<HTMLButtonElement>('[data-test-id="exp-help"]');
    expect(helpBtn?.getAttribute('aria-label')).toBe('About Experiments');
    act(() => {
      helpBtn?.click();
    });
    expect(document.querySelector('[data-test-id="exp-help-popover"]')?.textContent).toContain('Split traffic');

    view.rerender(createElement(PageHeader, { title: 'Section', as: 'h2', testId: 'exp-header' }));
    expect(header.querySelector('h2.dui-page-header__title--h2')?.textContent).toBe('Section');
    view.unmount();
  });
});

describe('SectionCard, EmptyState, LoadingSkeleton', () => {
  it('renders SectionCard tones, paddings, header, body, footer, and semantic element', () => {
    const view = mount(
      createElement(
        SectionCard,
        {
          as: 'article',
          title: 'Danger zone',
          description: 'Irreversible site actions.',
          actions: createElement('span', null, 'Action'),
          footer: createElement('span', null, 'Footer'),
          tone: 'danger',
          padding: 'lg',
          testId: 'danger-card',
        },
        createElement('p', null, 'Body content'),
      ),
    );

    const card = view.container.querySelector('[data-test-id="danger-card"]')!;
    expect(card.tagName).toBe('ARTICLE');
    expect(card.className).toContain('dui-section-card--danger');
    expect(card.className).toContain('dui-section-card--pad-lg');
    expect(card.querySelector('.dui-section-card__title')?.textContent).toBe('Danger zone');
    expect(card.querySelector('.dui-section-card__footer')?.textContent).toBe('Footer');
    view.unmount();
  });

  it('renders EmptyState with icon, title, description, CTA, and compact variant', () => {
    const view = mount(
      createElement(EmptyState, {
        icon: createElement('span', null, '◎'),
        title: 'No experiments yet',
        description: 'Create your first rollout to start measuring conversions.',
        action: createElement('button', { type: 'button', 'data-test-id': 'cta' }, 'Create'),
        compact: true,
        testId: 'empty-exp',
      }),
    );

    const empty = view.container.querySelector('[data-test-id="empty-exp"]')!;
    expect(empty.className).toContain('dui-empty-state--compact');
    expect(empty.querySelector('.dui-empty-state__icon')?.getAttribute('aria-hidden')).toBe('true');
    expect(empty.querySelector('h2')?.textContent).toBe('No experiments yet');
    expect(empty.querySelector('[data-test-id="cta"]')?.textContent).toBe('Create');
    view.unmount();
  });

  it('renders LoadingSkeleton single and multi-line variants with accessible status attributes', () => {
    const view = mount(
      createElement(LoadingSkeleton, {
        variant: 'line',
        lines: 3,
        label: 'Loading experiments',
        testId: 'sk-lines',
      }),
    );

    const group = view.container.querySelector('[data-test-id="sk-lines"]')!;
    expect(group.getAttribute('role')).toBe('status');
    expect(group.getAttribute('aria-busy')).toBe('true');
    expect(group.getAttribute('aria-label')).toBe('Loading experiments');
    const lines = group.querySelectorAll('.dui-skeleton--line');
    expect(lines).toHaveLength(3);
    expect(lines[2]?.className).toContain('dui-skeleton--line-short');

    view.rerender(
      createElement(LoadingSkeleton, {
        variant: 'card',
        width: 320,
        height: 180,
        testId: 'sk-card',
      }),
    );
    const card = view.container.querySelector<HTMLElement>('[data-test-id="sk-card"]')!;
    expect(card.className).toContain('dui-skeleton--card');
    expect(card.style.width).toBe('320px');
    expect(card.style.height).toBe('180px');
    view.unmount();
  });
});

describe('Badge and StatusPill', () => {
  it('renders all 5 semantic tones, mono/sm flags, and dot indicator on StatusPill', () => {
    const tones = ['neutral', 'ok', 'warn', 'danger', 'accent'] as const;
    const view = mount(
      createElement(
        'div',
        null,
        ...tones.map((tone) => createElement(Badge, { key: tone, tone, size: 'sm', mono: true, testId: `badge-${tone}` }, tone)),
        createElement(StatusPill, { tone: 'ok', testId: 'pill-running' }, 'running'),
      ),
    );

    for (const tone of tones) {
      const el = view.container.querySelector(`[data-test-id="badge-${tone}"]`)!;
      expect(el.className).toContain(`dui-badge--${tone}`);
      expect(el.className).toContain('dui-badge--sm');
      expect(el.className).toContain('dui-badge--mono');
      expect(el.getAttribute('data-tone')).toBe(tone);
      expect(el.querySelector('.dui-badge__dot')).toBeNull();
    }
    const pill = view.container.querySelector('[data-test-id="pill-running"]')!;
    expect(pill.querySelector('.dui-badge__dot')).toBeTruthy();
    expect(pill.textContent).toBe('running');
    view.unmount();
  });
});

describe('Tabs, TabPanel, and SegmentedControl keyboard a11y', () => {
  const items = [
    { value: 'overview', label: 'Overview', count: 4 },
    { value: 'disabled', label: 'Disabled', disabled: true },
    { value: 'rules', label: 'Rules', icon: '⚡' },
    { value: 'history', label: 'History' },
  ] as const;

  it('TabsModel skips disabled tabs and wraps on ArrowRight/ArrowLeft/Home/End', () => {
    expect(TabsModel.nextIndex(items, 0, 'ArrowRight')).toBe(2);
    expect(TabsModel.nextIndex(items, 2, 'ArrowRight')).toBe(3);
    expect(TabsModel.nextIndex(items, 3, 'ArrowRight')).toBe(0);
    expect(TabsModel.nextIndex(items, 0, 'ArrowLeft')).toBe(3);
    expect(TabsModel.nextIndex(items, 3, 'Home')).toBe(0);
    expect(TabsModel.nextIndex(items, 0, 'End')).toBe(3);
    expect(TabsModel.nextIndex(items, 0, 'Enter')).toBe(-1);
    expect(TabsModel.nextIndex([{ value: 'only', disabled: true }], 0, 'ArrowRight')).toBe(-1);
  });

  it('implements roving tabindex, ArrowLeft/ArrowRight/Home/End focus & selection, and TabPanel pairing', () => {
    let active: string = 'overview';
    const onChange = vi.fn((next: string) => {
      active = next;
    });

    const renderView = () => createElement(
      'div',
      null,
      createElement(Tabs, {
        items,
        value: active,
        onChange,
        ariaLabel: 'Experiment sections',
        idPrefix: 'exp',
        size: 'sm',
        testId: 'exp-tabs',
      }),
      createElement(TabPanel, { value: 'overview', activeValue: active, idPrefix: 'exp', testId: 'panel-overview' }, 'Overview body'),
      createElement(TabPanel, { value: 'rules', activeValue: active, idPrefix: 'exp', testId: 'panel-rules' }, 'Rules body'),
    );

    const view = mount(renderView());
    const tablist = view.container.querySelector('[role="tablist"]')!;
    expect(tablist.getAttribute('aria-label')).toBe('Experiment sections');

    const tOverview = view.container.querySelector<HTMLButtonElement>('[data-test-id="exp-tabs-overview"]')!;
    const tDisabled = view.container.querySelector<HTMLButtonElement>('[data-test-id="exp-tabs-disabled"]')!;
    const tRules = view.container.querySelector<HTMLButtonElement>('[data-test-id="exp-tabs-rules"]')!;
    const tHistory = view.container.querySelector<HTMLButtonElement>('[data-test-id="exp-tabs-history"]')!;

    expect(tOverview.tabIndex).toBe(0);
    expect(tOverview.getAttribute('aria-selected')).toBe('true');
    expect(tOverview.getAttribute('aria-controls')).toBe('exp-panel-overview');
    expect(tRules.tabIndex).toBe(-1);
    expect(tDisabled.disabled).toBe(true);
    expect(view.container.querySelector('[data-test-id="panel-overview"]')?.getAttribute('role')).toBe('tabpanel');
    expect(view.container.querySelector('[data-test-id="panel-rules"]')).toBeNull();

    // ArrowRight skips disabled tab and selects Rules
    tOverview.focus();
    const rightEv = keyDown(tOverview, 'ArrowRight');
    expect(rightEv.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledWith('rules');
    expect(document.activeElement).toBe(tRules);

    view.rerender(renderView());
    expect(view.container.querySelector('[data-test-id="panel-rules"]')?.textContent).toBe('Rules body');

    // End jumps to History
    keyDown(tRules, 'End');
    expect(onChange).toHaveBeenCalledWith('history');
    expect(document.activeElement).toBe(tHistory);

    // Home jumps back to Overview
    keyDown(tHistory, 'Home');
    expect(onChange).toHaveBeenCalledWith('overview');
    expect(document.activeElement).toBe(tOverview);

    // ArrowLeft wraps to History
    keyDown(tOverview, 'ArrowLeft');
    expect(onChange).toHaveBeenCalledWith('history');
    expect(document.activeElement).toBe(tHistory);

    // Click triggers selection
    view.rerender(renderView());
    act(() => {
      tOverview.click();
    });
    expect(onChange).toHaveBeenLastCalledWith('overview');
    view.unmount();
  });

  it('SegmentedControl supports fullWidth and keyboard switching', () => {
    const onChange = vi.fn();
    const view = mount(
      createElement(SegmentedControl, {
        items: [
          { value: '24h', label: '24h' },
          { value: '7d', label: '7d' },
          { value: '14d', label: '14d' },
        ],
        value: '7d',
        onChange,
        fullWidth: true,
        ariaLabel: 'Window',
        testId: 'window-seg',
      }),
    );

    const list = view.container.querySelector('[data-test-id="window-seg"]')!;
    expect(list.className).toContain('dui-segmented--full');
    const tab7d = view.container.querySelector<HTMLButtonElement>('[data-test-id="window-seg-7d"]')!;
    const tab14d = view.container.querySelector<HTMLButtonElement>('[data-test-id="window-seg-14d"]')!;
    keyDown(tab7d, 'ArrowRight');
    expect(onChange).toHaveBeenCalledWith('14d');
    expect(document.activeElement).toBe(tab14d);
    view.unmount();
  });
});

describe('DataTable and DataTableModel', () => {
  interface IMetricRow {
    readonly branch: string;
    readonly share: number;
    readonly conversions: number | null;
  }

  const rows: readonly IMetricRow[] = [
    { branch: 'B', share: 30, conversions: null },
    { branch: 'A', share: 50, conversions: 12 },
    { branch: 'C', share: 20, conversions: 40 },
  ];

  const columns: readonly IDataTableColumn<IMetricRow>[] = [
    { key: 'branch', header: 'Branch', rowHeader: true, sortable: true, sortValue: (r) => r.branch, cell: (r) => r.branch },
    { key: 'share', header: 'Share', numeric: true, sortable: true, sortValue: (r) => r.share, cell: (r) => `${r.share}%` },
    { key: 'conv', header: 'Conv', align: 'right', sortable: true, sortValue: (r) => r.conversions, cell: (r) => r.conversions ?? '—' },
  ];

  it('cycles sort asc -> desc -> none, handles nulls cleanly, and emits row clicks', () => {
    expect(DataTableModel.nextSort(null, 'share')).toEqual({ key: 'share', direction: 'asc' });
    expect(DataTableModel.nextSort({ key: 'share', direction: 'asc' }, 'share')).toEqual({ key: 'share', direction: 'desc' });
    expect(DataTableModel.nextSort({ key: 'share', direction: 'desc' }, 'share')).toBeNull();

    const onRowClick = vi.fn();
    const onSortChange = vi.fn();
    const view = mount(
      createElement(DataTable<IMetricRow>, {
        columns,
        rows,
        rowKey: (r) => r.branch,
        rowDataAttrs: (r) => ({ 'data-branch': r.branch }),
        caption: 'Experiment metrics',
        compact: true,
        onRowClick,
        onSortChange,
        testId: 'metrics-table',
      }),
    );

    const table = view.container.querySelector('[data-test-id="metrics-table"]')!;
    expect(table.className).toContain('dui-table--compact');
    expect(table.querySelector('caption')?.textContent).toBe('Experiment metrics');

    const branches = () => [...table.querySelectorAll('tbody th[scope="row"]')].map((el) => el.textContent);
    expect(branches()).toEqual(['B', 'A', 'C']);

    const sortShare = view.container.querySelector<HTMLButtonElement>('[data-test-id="metrics-table-sort-share"]')!;
    act(() => {
      sortShare.click();
    });
    expect(branches()).toEqual(['C', 'B', 'A']);
    expect(sortShare.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    expect(onSortChange).toHaveBeenLastCalledWith({ key: 'share', direction: 'asc' });

    act(() => {
      sortShare.click();
    });
    expect(branches()).toEqual(['A', 'B', 'C']);
    expect(sortShare.closest('th')?.getAttribute('aria-sort')).toBe('descending');

    act(() => {
      sortShare.click();
    });
    expect(branches()).toEqual(['B', 'A', 'C']);
    expect(sortShare.closest('th')?.getAttribute('aria-sort')).toBe('none');

    // Sort with nulls pushes null values consistently
    const sortConv = view.container.querySelector<HTMLButtonElement>('[data-test-id="metrics-table-sort-conv"]')!;
    act(() => {
      sortConv.click();
    });
    expect(branches()).toEqual(['A', 'C', 'B']);

    // Row click and data-branch attribute
    const firstRow = table.querySelector<HTMLTableRowElement>('tbody tr')!;
    expect(firstRow.getAttribute('data-branch')).toBe('A');
    act(() => {
      firstRow.click();
    });
    expect(onRowClick).toHaveBeenCalledWith(rows[1], 0);
    view.unmount();
  });

  it('supports controlled sort and renders custom empty state when rows are empty', () => {
    const controlledSort: IDataTableSort = { key: 'branch', direction: 'asc' };
    const view = mount(
      createElement(DataTable<IMetricRow>, {
        columns,
        rows,
        rowKey: (r) => r.branch,
        sort: controlledSort,
        testId: 'ctrl-table',
      }),
    );

    const table = view.container.querySelector('[data-test-id="ctrl-table"]')!;
    expect([...table.querySelectorAll('tbody th')].map((el) => el.textContent)).toEqual(['A', 'B', 'C']);

    view.rerender(
      createElement(DataTable<IMetricRow>, {
        columns,
        rows: [],
        rowKey: (r) => r.branch,
        empty: createElement(EmptyState, { title: 'No data yet', testId: 'tbl-empty-card' }),
        testId: 'ctrl-table',
      }),
    );
    expect(view.container.querySelector('[data-test-id="ctrl-table"]')).toBeNull();
    expect(view.container.querySelector('[data-test-id="tbl-empty-card"]')?.textContent).toBe('No data yet');
    view.unmount();
  });
});
