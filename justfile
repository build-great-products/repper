set dotenv-load := false

port := env("PORT", "8787")

# List the recipes
help:
    @just --list

# Install dependencies
install:
    pnpm install --frozen-lockfile

# Serve the Worker on http://localhost:8787, offline: local D1, no remote
# bindings, and the local embedder from .dev.vars
dev: db-migrate-local
    pnpm exec wrangler dev --local --port {{ port }}

# Run two fake agents against `just dev` (in another terminal)
e2e:
    node scripts/e2e.ts http://localhost:{{ port }}

# Tests, in workerd against a local D1
test *args:
    pnpm exec vitest run {{ args }}

# Generate Worker types, then type-check
typecheck:
    pnpm exec wrangler types --strict-vars=false > /dev/null
    pnpm exec tsc

# Lint and format check
lint:
    pnpm exec biome check .

# Fix lint and formatting
fix:
    pnpm exec biome check --write .

# Bundle the Worker as a deploy would, without deploying
build:
    pnpm exec wrangler deploy --dry-run --outdir dist

# Everything that must pass: lint, typecheck, test, build
check: lint typecheck test build

# Apply migrations to the local D1 database in .wrangler/
db-migrate-local:
    pnpm exec wrangler d1 migrations apply DB --local
