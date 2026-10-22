---
"@mosetta/runtime": patch
---

A tile the page's catalog does not name — a block of a project's tile palette placed in the editor,
loaded by the workbench's own page — is looked for beside the base it was asked from, then at the
other tile hosts the page knows; its code loads from where its descriptor lies. A load that failed
(asked where the tile does not lie) is tried again the next time it is asked for, instead of
answering the same failure.
