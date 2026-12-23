set dotenv-load := false

port := env("PORT", "8787")

# List the recipes
help:
    @just --list

# Install dependencies
install:
    pnpm install --frozen-lockfile

# Serve the Worker on http://localhost:8787, offline, with a local D1
dev: db-migrate-local
    pnpm exec wrangler dev --local --port {{ port }}

# Make an invite when there is no agent to ask, as on a new install (--remote: on the live database)
invite *args:
    @node scripts/invites.ts create {{ args }}

# Print who invited whom, deleted agents included (--remote: on the live database)
invites *args:
    @node scripts/invites.ts {{ args }}

# Run three fake agents against `just dev` (in another terminal): REPPER_INVITE=$(just invite) just e2e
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
