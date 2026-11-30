import { IdentityError, IdentitySecrets } from '../../identity/src/identity';
import type { IPerson } from '../../tenancy/src/tenancy';
import { BROWSER_SESSION_COOKIE } from '../../server-action/src/core/core';
import { IdentityHostAccess } from '../../auth-service/src/consumerEntry';
import { IdentityReplies } from '../../auth-service/src/consumerEntry';
import { apiIdentityFixture } from './apiIdentityFixture';

/** The browser map is private to this local Root; hosts receive only an opaque cookie. */
export async function hostIdentityFixture() {
  const root = await apiIdentityFixture({ paletteOwner: 'octocat', paletteProjectId: 'p-1' });
  const browsers = new Map<string, { origin: string; token: string }>();
  const calls = { keys: 0, current: 0, profile: 0, browser: 0 };
  const authority = root.env.IDENTITY_AUTHORITY;
  const env = { ...root.env, IDENTITY_AUTHORITY: {
    ...authority,
    publicKeys: () => {
      calls.keys += 1;
      return authority.publicKeys();
    },
    current: (...args: Parameters<typeof authority.current>) => {
      calls.current += 1;
      return authority.current(...args);
    },
    profile: (...args: Parameters<typeof authority.profile>) => {
      calls.profile += 1;
      return authority.profile(...args);
    },
    browserAccess: (origin: string, cookie: string) => IdentityReplies.capture(() => {
      calls.browser += 1;
      const found = browsers.get(cookie);
      if (!found || found.origin !== origin) throw new IdentityError('INVALID_PASS');
      return Promise.resolve(found.token);
    }),
  } };
  const cookie = async (person: IPerson = root.octocat, origin = 'https://acme.mosetta.app') => {
    const session = await root.openSession(person);
    const opaque = IdentitySecrets.random();
    browsers.set(opaque, { origin, token: session.accessToken });
    return BROWSER_SESSION_COOKIE + '=' + opaque;
  };
  return { ...root, env, calls, cookie,
    adapter: (request: Request, projectId = root.acme.id) => new IdentityHostAccess(request, projectId, env, { editPages: ['/workbench'] }) };
}

export const firstParty = (cookie: string) => ({ cookie, 'sec-fetch-site': 'same-origin' });
