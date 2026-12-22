# @mosetta/media-picker

Reusable `<MediaPicker />` React component for Mosetta `.editor.tsx` tile forms and shared Media 2.0 UI primitives (`MediaBrowser`, `MediaUploadModal`, `MediaDetailModal`, `MediaLibraryClient`, `MediaUploadClient`).

## Quick Start

Import the component and CSS slices explicitly (no CSS is auto-imported by JS modules):

```tsx
import { MediaPicker } from '@mosetta/media-picker';
import '@mosetta/media-picker/styles.css';
import '@mosetta/ui/dialog.css';
import '@mosetta/ui/select.css';
import '@mosetta/ui/composer.css';

<MediaPicker
  label="Image"
  kind="image"
  value={draft.src ?? ''}
  allowPublish
  onChange={(src, meta) => update({ src, ...(meta?.alt ? { alt: meta.alt } : {}) })}
/>;
```

## Automatic Environment Detection

`<MediaPicker />` adapts automatically without author configuration:

1. **SSR / Preview** (`typeof window === 'undefined'` or `useIsPreviewMode()`): static render with zero network requests.
2. **Workbench / DI host** (`MEDIA_UPLOAD_TOKEN` present): full library picker modal, upload modal with crop/dedup/AI describe, preview, publish, and URL input.
3. **Mosetta host without DI token**: detects `/__mosetta__/project` media capability once per origin, initializes `MediaUploadClient`, and runs in full mode.
4. **Standalone / external host**: clean URL input and optional custom `onUpload` handler without 404 spam.
