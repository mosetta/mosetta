# @mosetta/server-action

## 0.0.6

### Patch Changes

- Updated dependencies
  - @mosetta/provider@0.0.6
  - @mosetta/runtime@0.0.6
  - @mosetta/router@0.0.6
  - @mosetta/di@0.0.6

## 0.0.5

### Patch Changes

- 92417dc: Who may call a server action is the action's to say: every action has an `authorize` (abstract — an action without it
  does not compile), run after the input is validated and before the action; refused, the call is a 401 when nobody is
  vouched for and a 403 otherwise. It decides by the input, the request and the caller — what the host vouches for, in
  the host's own words: the framework passes the identity header's JSON object through whole and knows no roles. The
  mosetta platform says `{ via, login, email?, roles? }` (`roles: ['editor']` for the site's editors, on server actions);
  `mosetta dev` vouches for the developer at the machine as an editor. `<name>.public.ts` and the runner's check of it
  are gone: the platform's gate no longer decides for actions, and only keeps a visitor's calls within bounds.
  - @mosetta/di@0.0.5
  - @mosetta/provider@0.0.5
  - @mosetta/router@0.0.5
  - @mosetta/runtime@0.0.5

## 0.0.4

### Patch Changes

- 7577aa3: A server action asks the project's secrets by name — `SECRETS_TOKEN` (`get(name)` → the value or null) — and reads the
  request it answers — `REQUEST_TOKEN` (its address and headers). The host grants each server module's isolate a
  capability for its own scopes (`/`, `/<namespace>`, `/<namespace>/<module>`, the narrowest wins); no value sits in an
  isolate's env, and pages get none. The registry keeps a project's secrets and plain settings, sealed with AES-GCM under
  a root key the host provides. `mosetta dev` reads them from `.mosetta/secrets.json`.
  - @mosetta/di@0.0.4
  - @mosetta/provider@0.0.4
  - @mosetta/router@0.0.4
  - @mosetta/runtime@0.0.4

## 0.0.3

### Patch Changes

- 1330d5d: Code is published THROUGH a platform: `mosetta push` describes the build (both catalogs, every file with its SHA-256,
  the commit it comes from), asks the platform's API for a plan and sends the files it asks for — no store key on the
  publisher's side. The release rules check a fresh module's bytes against the catalog entry that vouches for them, on
  either path. A runner can grant stores to server actions only (found by name), never read for its own modules — how
  the platform's API writes code stores whose keys stay with its host; the host names the publish target in a header of
  its own, beside the caller's identity.
- Updated dependencies [1330d5d]
- Updated dependencies [886c43a]
  - @mosetta/provider@0.0.3
  - @mosetta/di@0.0.3
  - @mosetta/router@0.0.3
  - @mosetta/runtime@0.0.3

## 0.0.2

### Patch Changes

- @mosetta/di@0.0.2
- @mosetta/provider@0.0.2
- @mosetta/router@0.0.2
- @mosetta/runtime@0.0.2
