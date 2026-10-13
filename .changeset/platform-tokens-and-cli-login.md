---
"@mosetta/cli": patch
"@mosetta/cloudflare": patch
"@mosetta/tenancy": patch
---

A person acts on the platform from a program with a platform token: `mosetta login` signs the CLI in by a code the
person approves in the browser (a device flow), and keeps the token per installation in their config folder, readable
by them only; `MOSETTA_TOKEN` wins over it. The registry keeps tokens as hashes only, and the CLI's sign-in requests;
the cabinet's Worker makes, lists and revokes tokens and approves sign-ins.
