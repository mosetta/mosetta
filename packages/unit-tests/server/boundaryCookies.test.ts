import { describe, expect, it } from 'vitest';
import { BROWSER_SESSION_COOKIE, SESSION_COOKIE } from '../../server-action/src/core/core';
import { inwardHeaders, outward } from '../../server/src/factory/shared';

describe('trusted identity cookies at the isolate boundary', () => {
  it('removes host-only identity cookies and login state while preserving application cookies', () => {
    const headers = new Headers({ cookie: `${SESSION_COOKIE}=legacy; theme=dark; ${BROWSER_SESSION_COOKIE}=opaque; __Host-mosetta-login-state=attempt` });
    expect(inwardHeaders(headers).get('cookie')).toBe('theme=dark');
  });

  it('prevents application code from setting or clearing any reserved identity cookie', () => {
    const headers = new Headers();
    for (const line of [`${BROWSER_SESSION_COOKIE}=forged; Path=/; Secure`, '__Host-mosetta-login-state=forged; Path=/; Secure',
      `${SESSION_COOKIE}=forged; Path=/`, 'theme=dark; Path=/']) headers.append('set-cookie', line);
    expect(outward(new Response(null, { headers })).headers.getSetCookie()).toEqual(['theme=dark; Path=/']);
  });
});
