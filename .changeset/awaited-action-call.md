---
"@mosetta/react": patch
"@mosetta/server-action": patch
---

`useServerActionCall(token)` — an action called and awaited where the next step needs its answer (a wizard's step, several calls in a row): `const ask = useServerActionCall(token); const answer = await ask(input)`. A refusal is thrown as `ServerActionCallError` with the server's code; a call that succeeds invalidates the token's tags as a mutation does. The data manager gains `call()` for it — one request, no cache entry, never aborted.
