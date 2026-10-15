---
"@mosetta/server-action": patch
"@mosetta/server": patch
"@mosetta/build": patch
"@mosetta/cloudflare": patch
---

Who may call a server action is the action's to say: every action has an `authorize` (abstract — an action without it
does not compile), run after the input is validated and before the action; refused, the call is a 401 when nobody is
vouched for and a 403 otherwise. It decides by the input, the request and the caller — what the host vouches for, in
the host's own words: the framework passes the identity header's JSON object through whole and knows no roles. The
mosetta platform says `{ via, login, email?, roles? }` (`roles: ['editor']` for the site's editors, on server actions);
`mosetta dev` vouches for the developer at the machine as an editor. `<name>.public.ts` and the runner's check of it
are gone: the platform's gate no longer decides for actions, and only keeps a visitor's calls within bounds.
