---
title: Open Protocol, Self-Hosting, and Mosetta Cloud
shortTitle: Self-Hosting & Cloud
group: Core Concepts
description: How Mosetta keeps the protocol open and portable across workerd, S3, and SQLite—and why Mosetta Cloud removes the infrastructure burden.
slug: self-hosting-and-platform
order: 8
---

# Open-Source Protocol, Self-Hosting, and Mosetta Cloud

Developers rightly distrust platforms that trap their UI and data inside a closed proprietary cloud. At the same time, most teams do not want to spend weeks wiring isolate runtimes, domain routing, per-site databases, secret stores, and palette release pipelines.

Mosetta resolves that tension with a strict open-core boundary: **the protocol and runtime are open-source and portable; Mosetta Cloud is the effortless home that runs them for you.**

## What is open and portable

- **Open-source protocol & packages:** The core runtime (`@mosetta/core`, `@mosetta/runtime`, `@mosetta/server`), React bindings (`@mosetta/react`), visual editor (`@mosetta/editor`), CLI and builder (`@mosetta/cli`, `@mosetta/build`), and tile kits are open-source on GitHub (`mosetta/mosetta`).
- **Standard web primitives underneath:**
  - **Execution:** Cloudflare's open-source `workerd` runtime (runs locally, on a Linux VPS, Docker/Kubernetes, or Cloudflare Workers).
  - **Storage:** Any S3-compatible object store (R2, AWS S3, MinIO) for immutable tile artifacts, media, and page revisions.
  - **Database:** Standard SQLite (D1-compatible client interface via `DATABASE_TOKEN`).
- **Zero cloud lock-in in builds:** `mosetta build` compiles purely from local files and installed packages without phoning home. Static exports (`mosetta build --spa`) run on any plain CDN when no server actions are needed.
- **One-command VPS installer:** Spin up the full multi-tenant Mosetta platform (Cabinet, Visual Editor, Edge SSR, per-site SQLite, Caddy automatic HTTPS & custom site domains, optional Pocket ID passkey OIDC, and encrypted S3 backups) from prebuilt multi-arch GHCR images:

```bash
curl -fsSL https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps/install.sh | sh
```

- **Portable site archives:** Move any site between a local dev server, a self-hosted VPS, and Mosetta Cloud with `mosetta export --site <domain>` and `mosetta import <archive.tar.gz>`.

@callout note | Full reference | Looking for CLI flags, blueprint JSON format, or the complete 23-package catalog? See [Packages, CLI & Protocol Reference](/packages-and-protocol).

## Self-Host vs Mosetta Cloud

You are always free to run Mosetta on your own servers. Here is an honest look at what you take on yourself versus what Mosetta Cloud handles out of the box:

| Capability | Self-Host (Open Protocol) | Mosetta Cloud (Managed) |
|---|---|---|
| **Tiles, palettes & editor** | Identical open-source packages | Identical open-source packages |
| **Runtime & edge caching** | Provision & monitor `workerd` fleet, reverse proxy, TLS, cache invalidation | Managed global edge isolates + revision-keyed cache out of the box |
| **Domains & partial adoption** | Configure your own proxy, certificates, and route mapping | Instant `.mosetta.app` subdomain + copy-paste rewrite recipes for your domain |
| **Per-site SQLite database** | Provision SQLite/storage volumes, backups, and point-in-time recovery | Automatic isolated SQLite up to 10 GB per site, zero connection strings |
| **Scoped secrets & OAuth** | Run your own KMS/encryption keys, OIDC provider, and role store | Built-in scoped secrets, OIDC roles, invitations, and OAuth 2.1 for `/mcp` |
| **Palette publishing & CI** | Host artifact buckets, integrity catalogs, and build runners | One-command `mosetta push` with immutable catalogs and instant editor sync |
| **AI Studio & Service Palettes** | Configure model keys, browser screenshots, and service handshakes | Integrated AI Studio, voice composer, and one-click Service Palette consent |

## The optimal path for most teams

1. **Start on Mosetta Cloud** so your team focuses 100% on product, content, and custom React tiles—not infrastructure plumbing.
2. **Adopt incrementally:** Mount a blog, docs hub, or landing section behind your existing domain (`yourproduct.com/blog`) via rewrites without risking your core app.
3. **Keep permanent leverage:** Because every tile is standard TypeScript and every page is structured JSON running on an open-source protocol, you always retain the option to move to your own `workerd` + S3 + SQLite stack whenever compliance or scale calls for it.

Ready to build? Head to [Quick Start](/quick-start) or explore the package reference in the sidebar.
