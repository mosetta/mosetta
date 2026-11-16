import { describe, expect, it } from 'vitest';
import { IdentityOAuthClients } from '../../identity/src/identity';
import type { IIdentityOAuthClients } from '../../identity/src/identity';

export function oauthClientContract(name: string, make: () => Promise<{ store: IIdentityOAuthClients; cleanup?: () => void }>) {
  describe(name, () => {
    it('registers a public program with durable exact redirects and isolated copies', async () => {
      const f = await make();
      try {
        const clients = new IdentityOAuthClients(f.store, () => 1000);
        const redirects = ['https://client.test/callback?static=one', 'http://127.0.0.1:12345/callback'];
        const registered = await clients.register({ name: 'Test client', redirectUris: redirects });
        expect(registered.id).toMatch(/^client_[A-Za-z0-9_-]{43}$/);
        expect(registered).toMatchObject({ name: 'Test client', createdAt: 1000, redirectUris: [...redirects] });
        redirects.push('https://untrusted.test/callback');
        const read = await clients.read(registered.id);
        expect(read?.redirectUris).toHaveLength(2);
        expect(read).not.toHaveProperty('secret');
        expect(read).not.toHaveProperty('mode');
        expect(await clients.read('unknown')).toBeNull();
      } finally {
        f.cleanup?.();
      }
    });

    it('rejects unsafe redirects and attempts to select an interactive client mode', async () => {
      const f = await make();
      try {
        const clients = new IdentityOAuthClients(f.store, () => 1000);
        for (const redirectUris of [[], ['http://public.test/callback'], ['https://user:password@client.test/callback'],
          ['https://client.test/callback#fragment'], ['https://client.test', 'https://client.test']]) {
          await expect(clients.register({ name: 'Client', redirectUris })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
        }
        await expect(clients.register({ name: 'Client', redirectUris: ['https://client.test'], mode: 'browser' } as never)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      } finally {
        f.cleanup?.();
      }
    });
  });
}
