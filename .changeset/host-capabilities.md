---
"@mosetta/content": patch
"@mosetta/cloudflare": patch
---

`@mosetta/content/host`: a host describes what it keeps for the editor beyond the protocol's routes — an assistant, the project's notes, its secrets — by name, with the path where each answers (`HOST_CAPABILITIES`, `hostCapabilitiesOf`). A host's project description at `/__mosetta__/project` now carries `capabilities`; the editor offers what is declared and guesses no path.
