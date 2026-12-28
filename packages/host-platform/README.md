# Project JavaScript context lifetime

On a shared project served by the native Mosetta host, a project owner can choose
how dynamic server-side rendering and ServerAction workers handle JavaScript state.
The preference is stored in the platform registry and applies to the whole project,
including its custom domains. It does not change how platform, API or auth workers run.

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

Install registry migration `0025_project_runtime_contexts` before deploying the
updated platform bundle. Deploy the matching native runtime to every serving
node. The registry lookup runs at the first dynamic dispatch of each request,
outside the public site cache. If the lookup fails, execution is refused.
An older native loader cannot run a project that requires isolation. The settings
endpoint returns HTTP 501 on hosts without support, including Cloudflare and
workerd adapters that do not implement this policy.
