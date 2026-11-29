// An action learns the block it is called from in the host's words: the runner reads the node off
// the page and hands it over in a header of its own. What is pinned: the header carries any
// settings (the page's words in any language) and reads back as written; what is not the host's
// word is no block; the action's `authorize` and `action` get it beside the input; the browser
// names where the call comes from in one form.
import { describe, expect, it } from 'vitest';
import { BLOCK_HEADER, HostContextCodec, ServerActionToken } from '../src/core/core';
import type { IBlock } from '../src/core/core';
import { defineServerSide, DiServerAction, ServerAction } from '../src/server/server';
import type { ICreateSchema, IServerActionAccess, IServerActionPayload } from '../src/server/server';

const block: IBlock = {
  page: 'home',
  node: 'contacts/form',
  reference: '_ns_shop_t_component_n_bookingForm_v_0_0_3',
  settings: { hours: ['10:00'], title: { en: 'Book a table', ru: 'Забронировать столик' }, note: { $ref: 'i18n/t1' } },
  draft: false,
};

describe('the block\'s header', () => {
  it('reads back as written, whatever language its settings are in', () => {
    const word = HostContextCodec.encodeBlock(block);
    expect(word, 'a header value: no padding, no plus, no slash').toMatch(/^[A-Za-z0-9_-]+$/);
    expect(HostContextCodec.parseBlock(word)).toEqual(block);
  });

  it('is no block when it is not the host\'s word', () => {
    for (const bad of [null, '', 'not base64!', HostContextCodec.encodeBlock({ ...block, page: 7 } as unknown as IBlock), btoa('[]')]) {
      expect(HostContextCodec.parseBlock(bad), String(bad)).toBeNull();
    }
    expect(HostContextCodec.parseBlock(HostContextCodec.encodeBlock({ ...block, settings: ['x'] } as unknown as IBlock))?.settings, 'settings are an object').toEqual({});
  });

  it('the call\'s origin: the page\'s, then the node — or none outside a page', () => {
    expect(HostContextCodec.blockOrigin('page=home', 'contacts/form')).toBe('page=home&node=contacts%2Fform');
    expect(HostContextCodec.blockOrigin('preview=home.d00dfeed-1', 'form')).toBe('preview=home.d00dfeed-1&node=form');
    expect(HostContextCodec.blockOrigin(null, 'form')).toBeNull();
    expect(HostContextCodec.blockOrigin('page=home', undefined)).toBeNull();
  });
});

const seen: unknown[] = [];
const bookToken = new ServerActionToken<{ at: string }, { booked: string }>({ actionName: 'book' });

@DiServerAction(bookToken)
class BookAction extends ServerAction<{ at: string }, { booked: string }> {
  authorize({ block: from }: IServerActionAccess<{ at: string }>) {
    seen.push({ authorize: from });
    return true;
  }

  action({ input, block: from }: IServerActionPayload<{ at: string }>) {
    seen.push({ action: from });
    const hours = (from?.settings.hours ?? []) as string[];
    if (!hours.includes(input.at)) throw new Error(`not offered: ${input.at}`);
    return Promise.resolve({ booked: input.at });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ at: builder.string() });
  }
}

const module = defineServerSide({ services: [BookAction] });
const call = (headers: Record<string, string>) => module.fetch(new Request('https://shop.example/api/server-action/_ns_shop_t_server_n_booking_v_0_0_3/book', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ at: '10:00' }),
}));

describe('an action called from a block', () => {
  it('gets the block in the host\'s words beside the input — in authorize and in the action', async () => {
    const answer = await call({ [BLOCK_HEADER]: HostContextCodec.encodeBlock(block) });
    expect(await answer.json()).toEqual({ booked: '10:00' });
    expect(seen.splice(0)).toEqual([{ authorize: block }, { action: block }]);
  });

  it('called from no block, is told so', async () => {
    const answer = await call({});
    expect(answer.status).toBe(500);
    expect(seen.splice(0)).toEqual([{ authorize: null }, { action: null }]);
  });
});
