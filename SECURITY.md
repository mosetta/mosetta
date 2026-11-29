# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Mosetta — including isolate sandbox escapes, SSRF bypasses, authentication/authorization flaws, CSRF/XSS issues, or supply-chain/integrity bypasses — **please do not open a public GitHub issue**.

Instead, report it privately using one of the following channels:

1. **GitHub Security Advisories** (preferred): open a private vulnerability report via the repository's **Security → Advisories → Report a vulnerability** page.
2. **Email:** contact `security@mosetta.org` with a concise description, reproduction steps (or proof of concept), affected package/version, and impact assessment.

## What to Expect

- We aim to acknowledge receipt within **72 hours**.
- We will coordinate disclosure timing with you and credit reporters who wish to be acknowledged once a fix is released.

## Scope Notes

- **In scope:** `@mosetta/*` packages, isolate boundary enforcement, factory gate routing/caching, server-action authorization and input validation, OIDC/session/access-pass handling, SSRF/path-traversal guards, and self-hosted VPS deployment defaults under `deploy/vps/`.
- **Out of scope:** Denial-of-service against third-party test endpoints, issues in unsupported Node.js versions (< 22), or vulnerabilities requiring physical access to the host machine.
