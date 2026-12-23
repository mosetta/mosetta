# @mosetta/app-kit

Portable client and isomorphic utilities for Mosetta apps and tile palettes, split into clean
tree-shakeable subpaths so server code never pulls in React:

- **`@mosetta/app-kit/search`** (0 deps, browser + server) — typo- and keyboard-layout-tolerant
  search (`qwerty` ↔ `йцукен`), `fuzzySearch`, `matchFuzzy`, `rankFuzzy`, `matchPath`,
  `wordStarts`, `otherLayout`, `editDistance`.
- **`@mosetta/app-kit/markdown`** (zero raw HTML) — `SafeMarkdown` AST parser and URL sanitizer
  (`http:`, `https:`, `mailto:`) plus React `SafeMarkdownView`. Import `@mosetta/app-kit/markdown.css`
  separately for the NovaContour stylesheet slice, or import `@mosetta/app-kit/markdown/parser`
  on the server with zero React dependency.
- **`@mosetta/app-kit/format`** (0 deps, browser + server) — `formatBytes`, `formatDuration`,
  `formatRelativeTime`, `formatDate`, `toCsv`, and SSR-safe `downloadBlob`.
- **`@mosetta/app-kit/install`** (0 deps, browser + server) — `InstallDeepLink`,
  `parseInstallDeepLink`, `buildPlatformInstallUrl`, `buildWorkbenchInstallUrl`,
  `normalizeCatalogBaseUrl`, `deriveProjectCatalogUrl`, and read-only `discoverCatalogFromProject`.
- **`@mosetta/app-kit/react`** (`react` peer) — `useActionMutation`, `useRevisionSync` (HTTP
  `409`/`412` conflict handling, `traceId` extraction, and optional cache invalidation),
  `useCursorList`, SSR-safe `createLocalStore<T>` + `useLocalStore`, `useClipboardCopy`,
  `useHotkeys`, and `useDebouncedValue`.

## Example

```tsx
import { fuzzySearch } from '@mosetta/app-kit/search';
import { SafeMarkdownView } from '@mosetta/app-kit/markdown';
import '@mosetta/app-kit/markdown.css';
import { formatBytes } from '@mosetta/app-kit/format';
import { useActionMutation, useDebouncedValue } from '@mosetta/app-kit/react';
```
