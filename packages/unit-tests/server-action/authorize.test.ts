// Who may call an action is the action's to say — every action does, explicitly. It decides by the
// valid input and by what the host vouches for about the caller (the host's words, unread by the
// framework): refused with nobody vouched for → 401, refused with somebody → 403, and the action
// never runs.
import { describe, expect, it } from 'vitest';
import { IDENTITY_HEADER, ServerActionToken } from '../../server-action/src/core/core';
import { defineServerActionsModule, DiServerAction, ServerAction } from '../../server-action/src/server/server';
import type { ICreateSchema, IServerActionAccess, IServerActionPayload } from '../../server-action/src/server/server';

const ran: string[] = [];
const seen: unknown[] = [];

const removeToken = new ServerActionToken<{ id: string }, { removed: string }>({ actionName: 'remove' });
const likeToken = new ServerActionToken<{ id: string }, { liked: string }>({ actionName: 'like' });

/** the distribution's own model: a moderator is whoever the host says is one of `groups: ['moderators']` */
const isModerator = (caller: IServerActionAccess<unknown>['caller']): boolean => Array.isArray(caller?.groups) && (caller.groups as unknown[]).includes('moderators');

@DiServerAction(removeToken)
class RemoveAction extends ServerAction<{ id: string }, { removed: string }> {
  authorize(access: IServerActionAccess<{ id: string }>) {
    seen.push({ input: access.input, caller: access.caller, url: access.request.url });
    return isModerator(access.caller);
  }

  action({ input }: IServerActionPayload<{ id: string }>) {
    ran.push(`remove ${input.id}`);
    return Promise.resolve({ removed: input.id });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string() });
  }
}

@DiServerAction(likeToken)
class LikeAction extends ServerAction<{ id: string }, { liked: string }> {
  authorize() {
    return Promise.resolve(true);
  }

  action({ input }: IServerActionPayload<{ id: string }>) {
    ran.push(`like ${input.id}`);
    return Promise.resolve({ liked: input.id });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string() });
  }
}

const module = defineServerActionsModule({ services: [RemoveAction, LikeAction] });
const call = (action: string, caller?: unknown, body: unknown = { id: 'c-1' }) => module.fetch(new Request(`https://blog.example/api/server-action/_ns_blog_t_server_n_comments_v_1/${action}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(caller === undefined ? {} : { [IDENTITY_HEADER]: JSON.stringify(caller) }) },
  body: JSON.stringify(body),
}));

describe('an action\'s authorize', () => {
  it('decides by the valid input and the caller in the host\'s words; a refused action never runs', async () => {
    const nobody = await call('remove');
    expect(nobody.status, 'nobody vouched for').toBe(401);
    expect(await nobody.json()).toMatchObject({ error: { code: 'SERVER_ACTION_UNAUTHORIZED', actionName: 'remove' } });
    const reader = await call('remove', { sub: 'u-1', groups: ['readers'] });
    expect(reader.status, 'somebody, not allowed').toBe(403);
    expect(await reader.json()).toMatchObject({ error: { code: 'SERVER_ACTION_FORBIDDEN' } });
    expect(ran, 'refused: not run').toEqual([]);

    const moderator = await call('remove', { sub: 'u-2', groups: ['moderators'] });
    expect(await moderator.json()).toEqual({ removed: 'c-1' });
    expect(seen.at(-1)).toEqual({ input: { id: 'c-1' }, caller: { sub: 'u-2', groups: ['moderators'] }, url: 'https://blog.example/api/server-action/_ns_blog_t_server_n_comments_v_1/remove' });

    expect(await (await call('like')).json(), 'open to anyone — said so').toEqual({ liked: 'c-1' });
    expect(ran).toEqual(['remove c-1', 'like c-1']);
  });

  it('an invalid input is answered before anybody is asked', async () => {
    const before = seen.length;
    expect((await call('remove', { groups: ['moderators'] }, { id: 7 })).status).toBe(400);
    expect(seen).toHaveLength(before);
  });
});
