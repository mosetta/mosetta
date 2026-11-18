# Mosetta cabinet

The cabinet palette contains the project list, site settings, onboarding and GitHub connection UI.
The host describes its configured Root account URL; the cabinet and workbench link to **Sessions
and keys** there. Account management requires the visitor's current global interactive session.
Programs and delegated callers cannot manage broader sessions, even when a browser cookie is present.

Root owns browser sign-in, `/account`, the program consent page and CLI device authorization.
Program creation always presents fresh consent for exact projects, scopes and operations, then uses
S256 PKCE and a one-use exchange. A program's access/refresh bundle is shown once. The account list
contains only safe family metadata and frozen ceilings, with separate family/descendant revocation.
Last verified activity is sampled after full verification; cache hits are not reported as individual use.

The former `/tokens` and `/cli/<code>` pages and their `SqlAccess` server actions are retired.
Use `mosetta login` for CLI device authorization and Root `/account` to inspect or revoke it.
Legacy credential rows are retained; retiring the UI does not migrate or erase stored data.

Primary registry SQL and private project metadata must never be a palette's `DATABASE` binding.
Project administration is moving to the private typed Root platform controller; the application's
SQL binding contains business data only. Site creation/move-in and the private onboarding task seed
must be wired together before that transition is published. The palette's arbitrary SQL registry
import action is removed. Registry copying/schema application requires the separate sealed operator
procedure; `tools/platform/registryCopy.mjs` refuses the retired public transport before any I/O.
