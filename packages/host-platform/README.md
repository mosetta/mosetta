# Project JavaScript context lifetime

On a shared project served by the native Mosetta host, a project owner can choose
how dynamic server-side rendering and ServerAction workers handle JavaScript state.
The platform registry stores the project default and optional overrides for
individual pages and actions. The settings cover custom domains and leave
platform, API and auth workers unchanged.

- `isolated` evaluates the module in a fresh context on every invocation. New
  user projects created through the platform and registry use this preference.
- `reusable` allows warm contexts. Existing projects without a stored preference
  keep this behavior. Globals can survive across visitors, and can also disappear
  on eviction, deployment or routing to another machine. Never store credentials,
  request data or authorization decisions in shared globals.

Use an authenticated owner session on the project's own origin. For example,
run this code in the project browser session to select isolation.

```js
const url = '/__mosetta__/runtime-context'
const saved = await fetch(url, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ contextPolicy: 'isolated' }),
})
if (!saved.ok) throw new Error('Unable to save context preference')
const current = await fetch(url)
if (!current.ok) throw new Error('Unable to read context preference')
const { contextPolicy, revision } = await current.json()
```

GET reports the stored preference and its revision. The operator can require
isolation even when the project permits reuse. A change rotates the worker
identity so a later return to `reusable` cannot revive the earlier context.
In-flight invocations retain the preference they already read. A replica sees
changes once they reach its registry. The setting does not flush HTTP caches or
clear databases, storage or explicitly shared host caches. It provides no
process-level crash isolation.

## Override one page or action

Fetch `GET /__mosetta__/runtime-context?catalog=1` with the owner session.
The response contains `targets` with a `kind` and an `id`. For SSR, use the
published page name, such as `home`. An action ID includes its package, tile
and action name, such as `@example/shop/cart/add`. Omit release versions.

```js
const target = new URLSearchParams({ kind: 'ssr', id: 'home' })
const endpoint = '/__mosetta__/runtime-context?' + target
const response = await fetch(endpoint, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ contextPolicy: 'inherit' }),
})
if (!response.ok) throw new Error('Unable to restore project default')
```

Use `isolated` or `reusable` to override the project default. A GET on the
same URL reports the resolved preference in `contextPolicy`, the project
`revision`, and the override in `handlerPolicy` and `handlerRevision`.
Changing a preference requires no build or release. Changing a release
preserves the preference. Even when two actions ship in one bundle, each
has its own warm globals. Preview and unrecognized routes use the project
default. The registry remembers up to 1,024 distinct configured targets per
project, including revisions of targets switched back to `inherit`.

## Deployment

Install registry migrations `0025_project_runtime_contexts` and
`0026_handler_runtime_contexts` before deploying the
updated platform bundle. Deploy the matching native runtime to every serving
node. The registry lookup runs at the first dynamic dispatch of each request,
outside the public site cache. If the lookup fails, execution is refused.
An older native loader cannot run a project that requires isolation. The settings
endpoint returns HTTP 501 on hosts without support, including Cloudflare and
workerd adapters that do not implement this policy.
