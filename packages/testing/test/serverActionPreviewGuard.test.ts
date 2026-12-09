import { createElement, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { defineComponentSide } from '@mosetta/react';
import {
  ServerActionCallError,
  useServerAction,
  useServerActionCall,
  useServerActionStream,
} from '@mosetta/react/server-action';
import { EServerActionStart, ServerActionStreamToken, ServerActionToken } from '@mosetta/server-action/core';
import { renderTile } from '../src/testing';

const queryToken = new ServerActionToken<{ readonly id: string }, { readonly label: string }>({
  actionName: 'loadItem',
  serverModuleName: 'demo',
});

const mutateToken = new ServerActionToken<{ readonly id: string }, { readonly ok: boolean }>({
  actionName: 'saveItem',
  serverModuleName: 'demo',
});

const streamToken = new ServerActionStreamToken<{ readonly prompt: string }, { readonly text: string }>({
  actionName: 'askStream',
  serverModuleName: 'demo',
});

const AutoQueryTile = defineComponentSide({
  Component() {
    const query = useServerAction({ token: queryToken, input: { id: '1' } });
    const label = query.isSuccess() ? query.serverData.label : query.isIdle() ? 'idle' : query.isLoading() ? 'loading' : 'error';
    return createElement('div', { 'data-test-id': 'status' }, label);
  },
});

const AllowlistedQueryTile = defineComponentSide({
  Component() {
    const query = useServerAction({ token: queryToken, input: { id: '1' }, allowInPreview: true });
    const label = query.isSuccess() ? query.serverData.label : query.isIdle() ? 'idle' : query.isLoading() ? 'loading' : 'error';
    return createElement('div', { 'data-test-id': 'status' }, label);
  },
});

const ImperativeAndStreamTile = defineComponentSide({
  Component() {
    const [callErr, setCallErr] = useState('');
    const [streamErr, setStreamErr] = useState('');
    const [manualErr, setManualErr] = useState('');
    const manual = useServerAction({ token: mutateToken, start: EServerActionStart.START_MANUAL });
    const call = useServerActionCall(mutateToken);
    const stream = useServerActionStream(streamToken);

    return createElement(
      'div',
      null,
      createElement('button', {
        type: 'button',
        'data-test-id': 'run-manual',
        onClick: () => {
          try {
            manual.start?.({ id: '1' });
          } catch (caught: unknown) {
            setManualErr(caught instanceof ServerActionCallError ? caught.code : 'UNKNOWN');
          }
        },
      }, 'Manual'),
      createElement('button', {
        type: 'button',
        'data-test-id': 'run-call',
        onClick: () => {
          void call({ id: '1' }).catch((caught: unknown) => {
            setCallErr(caught instanceof ServerActionCallError ? caught.code : 'UNKNOWN');
          });
        },
      }, 'Call'),
      createElement('button', {
        type: 'button',
        'data-test-id': 'run-stream',
        onClick: () => {
          void stream.start({ prompt: 'hi' }, () => {}).then((end) => {
            setStreamErr(end.error?.code ?? 'OK');
          });
        },
      }, 'Stream'),
      createElement('span', { 'data-test-id': 'manual-err' }, manualErr),
      createElement('span', { 'data-test-id': 'call-err' }, callErr),
      createElement('span', { 'data-test-id': 'stream-err' }, streamErr),
    );
  },
});

describe('useServerAction preview-mode runtime guard (PM-0039)', () => {
  it('blocks automatic serverAction queries in previewMode: true and palette by default', async () => {
    for (const mode of [true, 'palette'] as const) {
      await using rendered = await renderTile(AutoQueryTile, {
        previewMode: mode,
        actions: { loadItem: () => ({ label: 'from-backend' }) },
      });
      await rendered.flush();
      expect(rendered.actionCalls).toHaveLength(0);
      expect(rendered.text()).toBe('idle');
    }
  });

  it('executes automatic queries normally in live mode (previewMode omitted)', async () => {
    await using rendered = await renderTile(AutoQueryTile, {
      actions: { loadItem: () => ({ label: 'live-data' }) },
    });
    await rendered.waitFor(() => {
      expect(rendered.text()).toBe('live-data');
    });
    expect(rendered.actionCalls).toHaveLength(1);
  });

  it('allows explicitly allowlisted read-only queries with allowInPreview: true', async () => {
    await using rendered = await renderTile(AllowlistedQueryTile, {
      previewMode: 'palette',
      actions: { loadItem: () => ({ label: 'safe-preview-read' }) },
    });
    await rendered.waitFor(() => {
      expect(rendered.text()).toBe('safe-preview-read');
    });
    expect(rendered.actionCalls).toHaveLength(1);
  });

  it('blocks manual starts, useServerActionCall, and useServerActionStream with PREVIEW_BLOCKED', async () => {
    await using rendered = await renderTile(ImperativeAndStreamTile, {
      previewMode: true,
      actions: { saveItem: () => ({ ok: true }) },
    });
    await rendered.click('[data-test-id="run-manual"]');
    await rendered.click('[data-test-id="run-call"]');
    await rendered.click('[data-test-id="run-stream"]');

    await rendered.waitFor(() => {
      expect(rendered.query('[data-test-id="manual-err"]')?.textContent).toBe('PREVIEW_BLOCKED');
      expect(rendered.query('[data-test-id="call-err"]')?.textContent).toBe('PREVIEW_BLOCKED');
      expect(rendered.query('[data-test-id="stream-err"]')?.textContent).toBe('PREVIEW_BLOCKED');
    });
    expect(rendered.actionCalls).toHaveLength(0);
  });
});
