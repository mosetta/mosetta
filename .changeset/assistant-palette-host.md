---
"@mosetta/cloudflare": patch
---

The host keeps no assistant. `/__mosetta__/assistant`, `/__mosetta__/tools`, `/__mosetta__/onboarding` and `/__mosetta__/transcribe` are gone, and the icon's door draws nothing (`POST /__mosetta__/icon`): a site takes an assistant as a palette, and its turns, its tools for the site's connector, dictation and the icon it draws are that palette's own code with its own keys. The platform's Worker reads no model key (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `ASSISTANT_LADDER`, `INTERVIEW_MODEL`, `ONBOARDING_MODEL`), no `BROWSER` binding, no `TRANSCRIPTION_MODEL` and no `NPM_REGISTRY`. The modules `assistant`, `assistantOptions` and `githubTools` moved to the assistant's palette; `mcpInstructions`, `models` and `modelClient` are exported for it.
