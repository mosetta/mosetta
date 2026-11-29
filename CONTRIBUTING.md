# Contributing to Mosetta

Thank you for your interest in contributing to Mosetta!

## Prerequisites

- **Node.js 22+**
- **pnpm 9.15.9** (pinned via `packageManager`; enable with `corepack enable`)

## Getting Started

```sh
pnpm install
pnpm check       # lint + typecheck + unit tests + docs check
pnpm dev:playground
```

## Quality Gates

Every pull request must pass the full automated check suite (`pnpm check`):

- **Lint & architecture rules (`pnpm lint`):** `oxlint --type-aware` with strict production code budgets:
  - Production `.ts`/`.tsx` files: `<= 300` physical lines (`max-lines: 300`).
  - Functions: `<= 90` lines, cyclomatic complexity `<= 15`, `<= 3` parameters.
  - Explicit module boundary return types and exhaustive `switch` checks.
  - Typed domain errors extending `AppError` from `@mosetta/core` (`no-raw-error`, `app-error-subclass`, `no-silent-catch`).
  - Type naming convention: exported `interface` starts with `I`, exported `type` starts with `T`.
  - Layer isolation rules (`no-restricted-imports`, `no-durable-object-api`).
- **Type check (`pnpm typecheck`):** strict TypeScript across all workspace packages.
- **Unit tests (`pnpm test:unit`):** package-local unit tests live in `packages/<pkg>/test/*.test.ts` (outside `src/` and excluded from published npm `"files"`). Cross-package scenario tests live in `packages/unit-tests/`.
- **Documentation parity (`pnpm docs:check`):** regenerate module docs with `pnpm docs` whenever `@doc` annotations change.
- **Integration tests (`pnpm test:integration` / `pnpm test:integration:exclusive`):** run real builds and isolated runtimes on dynamic ports.

## Pull Request Guidelines

1. Keep changes focused and well-tested; add unit tests under `packages/<pkg>/test/` for new behavior or bug fixes.
2. Follow the OOP conventions for non-React services/mechanisms and plain named `function` declarations for React components and hooks.
3. Never commit secrets, credentials, or environment-specific paths.
4. Ensure `pnpm check` passes locally with zero warnings and zero errors before requesting review.

## Security Issues

Please report security vulnerabilities privately as described in [SECURITY.md](./SECURITY.md).
