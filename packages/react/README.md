# @mosetta/react

The React binding of the mosetta protocol: what a tile's sides are written with. The whole of it —
sides, settings schemas, editor forms, server actions, the rules a palette lives by — is in
[AUTHORING.md](./AUTHORING.md), shipped with the package.

A tile is a folder under `tiles/` whose files are its sides — `tiles/<name>/<name>.<side>.tsx`. The
component side is what the visitor sees; it reads the settings a content manager filled in the
editor, and renders the blocks placed into it:

```tsx
import { defineComponentSide, useChildren, useSettings } from '@mosetta/react';

interface IGreetingSettings { text: string }

export default defineComponentSide<IGreetingSettings>({
  Component() {
    const { text } = useSettings<IGreetingSettings>();
    return <section><h1>{text}</h1>{useChildren({ max: 'many' })}</section>;
  },
  defaultSettings() {
    return { text: 'Hello' };
  },
});
```

The editor side edits the same settings as a draft:

```tsx
import { defineEditorSide, useSettingsDraft } from '@mosetta/react';

export default defineEditorSide({
  Component() {
    const { draft, update } = useSettingsDraft<IGreetingSettings>();
    return <input value={draft.text} onChange={(e) => update({ text: e.target.value })} />;
  },
});
```

## Entry points

| Entry | What it holds |
|---|---|
| `@mosetta/react` | side definers (`defineComponentSide`, `defineEditorSide`, `defineFallbackSide`, `defineRootComponentSide`), hooks (`useSettings`, `useChildren`, `useSettingsDraft`, `useTile`, `useRoute`, `useRouter`, `useHref`, `useStyler`, `useTheme`, `useAddToHead`, `useMediaUpload`, …), `Link`, the blueprint renderer |
| `@mosetta/react/server-action` | `useServerAction` — a tile's call of its server side, run on the server during server rendering; `useServerActionCall` — called and awaited; `useServerActionStream` — a streaming action's events as they come, with Stop |
| `@mosetta/react/ssr` | the root renderer a tile palette's server rendering is made with |
| `@mosetta/react/start` | `startAndMount` — the browser entry of a page's root tile |

Sources ship as TypeScript: the mosetta build compiles them with the tiles that use them.
