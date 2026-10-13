---
"@mosetta/build": patch
"@mosetta/provider": patch
"@mosetta/cli": patch
---

The release rules live in `@mosetta/build/release`, portable, for every publisher: `mosetta deploy` runs them against a
provider registry, a platform can run them on its side. A release writes each catalog over exactly the copy it planned
from and a module file only where none is, so two deploys into one store at once can no longer drop each other's
entries — the one overtaken plans again. A provider write takes a condition (`ifMatch`, `ifNoneMatch: '*'`), answered
412 when someone else got there first.
