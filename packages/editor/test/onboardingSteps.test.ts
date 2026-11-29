// The workbench's line of steps while the assistant moves a site in: read, build, look, then yours.
import { describe, expect, it } from 'vitest';
import { WorkbenchOnboarding } from '../tiles/workbench/onboarding';
import type { TChatItem } from '../tiles/workbench/assistantChat';

const tool = (name: string, status: 'running' | 'ok' | 'failed' = 'ok'): TChatItem => ({ kind: 'tool', id: name, name, summary: name, status });
const states = (items: TChatItem[], working: boolean, from: string | null = 'https://example.com/') => WorkbenchOnboarding.steps(items, working, from).map((s) => `${s.id}:${s.state}`);
const user: TChatItem = { kind: 'user', text: 'move it' };

describe('moving a site in, step by step', () => {
  it('follows the assistant: reading, writing blocks, building pages, comparing — then the person\'s turn', () => {
    expect(states([user], true)).toEqual(['read:active', 'blocks:waiting', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
    expect(states([user, tool('read_web_page'), tool('look_at_page', 'running')], true), 'a look before anything is built is reading')
      .toEqual(['read:active', 'blocks:waiting', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
    expect(states([user, tool('read_web_page'), tool('edit_code', 'running')], true)).toEqual(['read:done', 'blocks:active', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
    expect(states([user, tool('edit_code'), tool('release_code'), tool('edit_draft', 'running')], true)).toEqual(['read:done', 'blocks:done', 'pages:active', 'compare:waiting', 'yours:waiting']);
    expect(states([user, tool('edit_draft'), tool('look_at_page', 'running')], true)).toEqual(['read:done', 'blocks:done', 'pages:done', 'compare:active', 'yours:waiting']);
    expect(states([user, tool('edit_draft'), tool('look_at_page'), tool('edit_draft', 'running')], true), 'a fix after comparing stays at comparing')
      .toEqual(['read:done', 'blocks:done', 'pages:done', 'compare:active', 'yours:waiting']);
    expect(states([user, tool('edit_draft'), tool('look_at_page'), { kind: 'assistant', text: 'done' }], false))
      .toEqual(['read:done', 'blocks:done', 'pages:done', 'compare:done', 'yours:active']);
  });

  it('reading code and packages to learn how is still reading — a look after it is no comparison', () => {
    expect(states([user, tool('look_at_page'), tool('read_code'), tool('read_package'), tool('search_code'), tool('look_at_page', 'running')], true))
      .toEqual(['read:active', 'blocks:waiting', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
  });

  it('a turn that ended in an error stopped where it was — not the person\'s turn yet', () => {
    expect(states([user, tool('read_web_page'), tool('edit_code'), { kind: 'error', text: 'the model answered 400' }], false))
      .toEqual(['read:done', 'blocks:stopped', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
  });

  it('a site that is only described has nothing to read: it starts with options to pick a direction from', () => {
    expect(states([user], true, null)).toEqual(['choose:active', 'blocks:waiting', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
    const shown = [user, tool('create_draft'), tool('create_draft'), tool('show_options'), { kind: 'assistant', text: 'Pick one.' } as TChatItem];
    expect(states(shown, false, null), 'options shown: the pick is the person\'s, not the end').toEqual(['choose:active', 'blocks:waiting', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
    expect(WorkbenchOnboarding.waitingForPick(shown)).toBe(true);
    const picked = [...shown, { kind: 'user', text: 'I pick option 2: Bold' } as TChatItem, tool('edit_code', 'running')];
    expect(WorkbenchOnboarding.waitingForPick(picked)).toBe(false);
    expect(states(picked, true, null)).toEqual(['choose:done', 'blocks:active', 'pages:waiting', 'compare:waiting', 'yours:waiting']);
  });

  it('the address loses its ask, nothing else', () => {
    expect(WorkbenchOnboarding.withoutParam('https://acme.mosetta.app/workbench?onboarding=1')).toBe('/workbench');
    expect(WorkbenchOnboarding.withoutParam('https://acme.mosetta.app/workbench/pages?x=1&onboarding=1#a')).toBe('/workbench/pages?x=1#a');
  });
});
