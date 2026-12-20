# Local Platform Quickstart

Run the complete Mosetta platform locally (Node.js and workerd + `sqld` + `Garage v2` + `Caddy`
+ built-in `dev-idp`) with a single command — no `/etc/hosts` edits and no external OIDC accounts.

> **Just editing tiles or a single site?** Use `pnpm dev` in https://github.com/mosetta/playground instead — it runs directly on
> `workerd` with zero Docker overhead.

## Start

```sh
pnpm dev:platform
```

On first run, `deploy/local/start.mjs`:
1. Verifies Docker is running.
2. Builds the Compose runtime image with Node and workerd. The initial native build can take tens of minutes. See [prebuilt artifacts](../vps/workerd/README.md). Use `--skip-bundle` to reuse an existing build.
3. Generates gitignored `deploy/local/.env.local` with random cryptographic keys.
4. Starts `caddy`, `edge-runtime`, `sqld`, and `garage` via Docker Compose.
5. Runs `deploy/vps/bootstrap.mjs` idempotently (Garage layout/buckets/keys, 44 `sqld` migrations,
   system `platform` and `template` projects, and health check).

Pass `--builder` to also start the optional Cloud Forge palette builder container:

```sh
node deploy/local/start.mjs --builder
```

## Local URLs

| Service | URL |
|---|---|
| Cabinet | `https://platform.mosetta.localhost` |
| Front door | `https://mosetta.localhost` |
| Dev IdP (1-click persona sign-in) | `https://idp.mosetta.localhost` |
| Auth authority | `https://auth.mosetta.localhost` |
| API / MCP | `https://api.mosetta.localhost` |
| Tenant sites | `https://<subdomain>.mosetta.localhost` |
| Direct edge health check | `http://127.0.0.1:9090/__mosetta_vps_health__` |

## Trusting Caddy's Local CA

`Caddyfile.local` uses `tls internal` to mint certificates for `*.mosetta.localhost`. To avoid
browser warnings and let Node scripts trust the local CA:

```sh
docker compose -f deploy/vps/docker-compose.yml -f deploy/local/docker-compose.local.yml \
  cp caddy:/data/caddy/pki/authorities/local/root.crt deploy/local/caddy-root.crt
```

- **macOS Keychain:** `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain deploy/local/caddy-root.crt`
- **Node / smoke suite:**
  ```sh
  NODE_EXTRA_CA_CERTS=deploy/local/caddy-root.crt \
    node tools/e2e-canary/scripts/apiSmoke.mjs --target local
  ```

## Custom Ports

If ports `80` or `443` are already in use on your machine, override them in `deploy/local/.env.local`
or in the environment before running `pnpm dev:platform`:

```sh
LOCAL_HTTP_PORT=8080 LOCAL_HTTPS_PORT=8443 pnpm dev:platform
```

## Stop & Reset

```sh
pnpm dev:platform:down   # stop containers, keep data volumes and .env.local
pnpm dev:platform:reset  # remove containers, volumes, and deploy/local/.env.local
```

## CLI container

The separate development image runs a single project through the same workerd host.
Use a trusted [Linux executor directory](../../packages/node-host/README.md) and build from the repository root.

```sh
docker buildx build --load --build-context workerd-native=/trusted/linux \
  -f deploy/local/Dockerfile -t mosetta-dev:local .
docker run --rm --init --network host -v "$PWD:/project" mosetta-dev:local dev --port 0 --no-typecheck
```

Run the second command in the project directory on Linux. Install the project's dependencies
for the target OS and architecture before starting. The container runs as the node user and needs
write access to the project metadata directory. The server reports the assigned loopback port
after startup. Keep its one-time login URL private. For desktop systems without host networking,
use the local CLI directly or access the loopback server inside the container.
