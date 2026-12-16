# @mosetta/auth-service

## 0.0.22

### Patch Changes

- Updated dependencies [3ea5b3c]
  - @mosetta/ui@0.0.61
  - @mosetta/host-platform@0.0.22
  - @mosetta/core@0.0.61
  - @mosetta/identity@0.0.61
  - @mosetta/server@0.0.61
  - @mosetta/server-action@0.0.61
  - @mosetta/tenancy@0.0.61

## 0.0.20

- Render account and consent in the shared NovaContour theme. Put program keys and browser sessions on separate pages.

## 0.0.19

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.58
  - @mosetta/host-platform@0.0.19
  - @mosetta/identity@0.0.58
  - @mosetta/server@0.0.58
  - @mosetta/server-action@0.0.58
  - @mosetta/tenancy@0.0.58

## 0.0.18

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.57
  - @mosetta/host-platform@0.0.18
  - @mosetta/identity@0.0.57
  - @mosetta/server@0.0.57
  - @mosetta/server-action@0.0.57
  - @mosetta/tenancy@0.0.57

## 0.0.17

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.56
  - @mosetta/core@0.0.56
  - @mosetta/tenancy@0.0.56
  - @mosetta/host-platform@0.0.17
  - @mosetta/server@0.0.56
  - @mosetta/identity@0.0.56

## 0.0.16

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.55
  - @mosetta/server@0.0.55
  - @mosetta/host-platform@0.0.16
  - @mosetta/tenancy@0.0.55
  - @mosetta/core@0.0.55
  - @mosetta/identity@0.0.55

## 0.0.15

### Patch Changes

- Reduce Workbench HTML GET and ServerAction latency across VPS and Cloudflare stages: non-blocking default-service bootstrap, service connection brand caching with NATS invalidation, per-request host identity memoization, trimmed editor execution grants, single-batch pages+prefabs listing, and conditional VPS manifest generation caching.
- Updated dependencies
  - @mosetta/server@0.0.54
  - @mosetta/tenancy@0.0.54
  - @mosetta/host-platform@0.0.15
  - @mosetta/core@0.0.54
  - @mosetta/identity@0.0.54
  - @mosetta/server-action@0.0.54

## 0.0.14

### Patch Changes

- Updated dependencies
  - @mosetta/host-platform@0.0.14

## 0.0.13

### Patch Changes

- Updated dependencies
  - @mosetta/tenancy@0.0.53
  - @mosetta/server@0.0.53
  - @mosetta/server-action@0.0.53
  - @mosetta/host-platform@0.0.13
  - @mosetta/core@0.0.53
  - @mosetta/identity@0.0.53

## 0.0.12

### Patch Changes

- Stage auth allowlist, end-to-end traceId propagation, hybrid source map stack symbolication, external ServerAction and SSR diagnostics with `mosetta logs`, and read-only `mosetta doctor --env`.
- Updated dependencies
  - @mosetta/core@0.0.52
  - @mosetta/host-platform@0.0.12
  - @mosetta/identity@0.0.52
  - @mosetta/server@0.0.52
  - @mosetta/server-action@0.0.52
  - @mosetta/tenancy@0.0.52

## 0.0.10

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.45
  - @mosetta/host-platform@0.0.10
  - @mosetta/server@0.0.45
  - @mosetta/tenancy@0.0.45
  - @mosetta/core@0.0.45
  - @mosetta/identity@0.0.45

## 0.0.9

### Patch Changes

- Add AI Agent preset, human-readable project names in /account, right-aligned card actions with Delete and Clear ended (migration 0046), and in-place program key access editing (/account/program/edit).
- Updated dependencies
  - @mosetta/identity@0.0.43
  - @mosetta/tenancy@0.0.43
  - @mosetta/host-platform@0.0.9
  - @mosetta/server-action@0.0.43
  - @mosetta/server@0.0.43
  - @mosetta/core@0.0.43

## 0.0.8

### Patch Changes

- Add static long-lived CI program keys (selectable 30d/90d/1y/never expiration), consent presets with deep-link support, redesigned single-line token copy UI, one-line JSON support in `MOSETTA_TOKEN`, and hardened GitHub Actions workflow templates.
- Updated dependencies
  - @mosetta/identity@0.0.42
  - @mosetta/tenancy@0.0.42
  - @mosetta/host-platform@0.0.8
  - @mosetta/server-action@0.0.42
  - @mosetta/server@0.0.42
  - @mosetta/core@0.0.42

## 0.0.7

### Patch Changes

- @mosetta/core@0.0.41
- @mosetta/identity@0.0.41
- @mosetta/server@0.0.41
- @mosetta/server-action@0.0.41
- @mosetta/tenancy@0.0.41
- @mosetta/host-platform@0.0.7

## 0.0.6

### Patch Changes

- @mosetta/core@0.0.40
- @mosetta/identity@0.0.40
- @mosetta/server@0.0.40
- @mosetta/server-action@0.0.40
- @mosetta/tenancy@0.0.40
- @mosetta/host-platform@0.0.6

## 0.0.5

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.39
  - @mosetta/host-platform@0.0.5
  - @mosetta/server-action@0.0.39
  - @mosetta/tenancy@0.0.39
  - @mosetta/core@0.0.39
  - @mosetta/identity@0.0.39

## 0.0.4

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.38
  - @mosetta/host-platform@0.0.4
  - @mosetta/tenancy@0.0.38
  - @mosetta/core@0.0.38
  - @mosetta/identity@0.0.38
  - @mosetta/server-action@0.0.38

## 0.0.3

### Patch Changes

- @mosetta/core@0.0.37
- @mosetta/identity@0.0.37
- @mosetta/server@0.0.37
- @mosetta/server-action@0.0.37
- @mosetta/tenancy@0.0.37
- @mosetta/host-platform@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.36
  - @mosetta/identity@0.0.36
  - @mosetta/server-action@0.0.36
  - @mosetta/host-platform@0.0.2
  - @mosetta/server@0.0.36
  - @mosetta/tenancy@0.0.36
