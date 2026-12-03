---
title: Open Protocol, Self-Hosting, and Mosetta Cloud
shortTitle: Self-Hosting & Cloud
group: Core Concepts
description: How Mosetta keeps the protocol open and portable across Node.js, Deno Edge Runtime, S3, and SQLite—and why Mosetta Cloud removes the infrastructure burden.
slug: self-hosting-and-platform
order: 8
---

# Open-Source Protocol, Self-Hosting, and Mosetta Cloud

Developers rightly distrust platforms that trap their UI and data inside a closed proprietary cloud. At the same time, most teams do not want to spend weeks wiring isolate runtimes, domain routing, per-site databases, secret stores, and palette release pipelines.

Mosetta resolves that tension with a strict open-core boundary: **the protocol and runtime are open-source and portable; Mosetta Cloud is the effortless home that runs them for you.**

## What is open and portable

- **Open-source protocol & packages:** The core runtime (`@mosetta/core`, `@mosetta/runtime`, `@mosetta/server`), React bindings (`@mosetta/react`), visual editor (`@mosetta/editor`), CLI and builder (`@mosetta/cli`, `@mosetta/build`), and tile kits are open-source on GitHub (`mosetta/mosetta`).
- **Standard web primitives underneath:**
  - **Execution:** Web Standard V8 isolates (`fetch`/`Request`/`Response`/`ReadableStream`) running on pure Node.js 22+ locally (`@mosetta/dev-runtime`, no Docker), open-source Deno `supabase/edge-runtime` on a self-hosted Linux VPS (`@mosetta/vps`), or managed global edge isolates on Mosetta Cloud.
  - **Storage:** Any S3-compatible object store (Garage v2 on VPS, AWS S3, MinIO, or R2) for immutable tile artifacts, media, and page revisions.
  - **Database:** Standard SQLite (D1-compatible `IDatabase` client interface via `DATABASE_TOKEN`, backed by `node:sqlite` locally, `sqld`/libSQL on VPS, or isolated SQLite in the cloud).
- **Zero cloud lock-in in builds:** `mosetta build` compiles purely from local files and installed packages with `esbuild` without phoning home. Static exports (`mosetta build --spa`) run on any plain CDN when no server actions are needed.
- **One-command VPS installer:** Spin up the full multi-tenant Mosetta platform (Cabinet, Visual Editor, Edge SSR, per-site SQLite, Caddy automatic HTTPS & custom site domains, optional Pocket ID passkey OIDC, ClickHouse telemetry, NATS horizontal scaling, and encrypted S3 backups) from prebuilt multi-arch GHCR images:

```bash
curl -fsSL https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps/install.sh | sh
```

- **Portable site archives:** Move any site between a local dev server, a self-hosted VPS, and Mosetta Cloud with `mosetta export <site>` and `mosetta import <archive.tar.gz> --site <site>`.

@callout note | Full reference | Looking for all 19 CLI commands, `package.json` palette manifests (`exports` & `mosetta`), `.mosetta/publish.json`, blueprint JSON format, or the complete package catalog? See [Packages, CLI & Protocol Reference](/packages-and-protocol).

## Self-Host vs Mosetta Cloud

You are always free to run Mosetta on your own servers. Here is an honest look at what you take on yourself versus what Mosetta Cloud handles out of the box:

| Capability | Self-Host (Open Protocol) | Mosetta Cloud (Managed) |
|---|---|---|
| **Tiles, palettes & editor** | Identical open-source packages | Identical open-source packages |
| **Runtime & edge caching** | Provision & monitor `supabase/edge-runtime` + Caddy TLS + optional NATS cluster | Managed global edge isolates + revision-keyed cache out of the box |
| **Domains & partial adoption** | Automatic Caddy HTTPS & DNS TXT custom domain verification | Instant `.mosetta.app` subdomain + copy-paste rewrite recipes for your domain |
| **Per-site SQLite database** | `sqld` (libSQL) volumes, scheduled encrypted S3 backups, and restore CLI | Automatic isolated SQLite up to 10 GB per site, zero connection strings |
| **Scoped secrets & OAuth** | Manage master key, Pocket ID / external OIDC provider, and role store | Built-in scoped secrets, OIDC roles, invitations, and OAuth 2.1 for `/mcp` |
| **Palette publishing & CI** | Host Garage v2 / S3 buckets, integrity catalogs, and build containers | One-command `mosetta push` with immutable catalogs and instant editor sync |
| **AI Studio & Service Palettes** | Configure model keys, browser screenshots, and service handshakes | Integrated AI Studio, voice composer, and one-click Service Palette consent |

## The optimal path for most teams

1. **Start on Mosetta Cloud** so your team focuses 100% on product, content, and custom React tiles—not infrastructure plumbing.
2. **Adopt incrementally:** Mount a blog, docs hub, or landing section behind your existing domain (`yourproduct.com/blog`) via rewrites without risking your core app.
3. **Keep permanent leverage:** Because every tile is standard TypeScript and every page is structured JSON running on an open-source protocol, you always retain the option to move to your own self-hosted VPS (`supabase/edge-runtime` + `sqld` + Garage S3) whenever compliance or scale calls for it.

Ready to build? Head to [Quick Start](/quick-start) or explore the package reference in the sidebar.
