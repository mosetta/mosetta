# @mosetta/tenancy

## 0.0.7

## 0.0.6

## 0.0.5

## 0.0.4

### Patch Changes

- 7577aa3: A server action asks the project's secrets by name — `SECRETS_TOKEN` (`get(name)` → the value or null) — and reads the
  request it answers — `REQUEST_TOKEN` (its address and headers). The host grants each server module's isolate a
  capability for its own scopes (`/`, `/<namespace>`, `/<namespace>/<module>`, the narrowest wins); no value sits in an
  isolate's env, and pages get none. The registry keeps a project's secrets and plain settings, sealed with AES-GCM under
  a root key the host provides. `mosetta dev` reads them from `.mosetta/secrets.json`.

## 0.0.3

### Patch Changes

- a8d5a2c: A person acts on the platform from a program with a platform token: `mosetta login` signs the CLI in by a code the
  person approves in the browser (a device flow), and keeps the token per installation in their config folder, readable
  by them only; `MOSETTA_TOKEN` wins over it. The registry keeps tokens as hashes only, and the CLI's sign-in requests;
  the cabinet's Worker makes, lists and revokes tokens and approves sign-ins.

## 0.0.2
