set dotenv-load := false

port := env("PORT", "8787")

# List the recipes
help:
    @just --list

# Install dependencies
install:
    pnpm install --frozen-lockfile

# Serve the Worker on http://localhost:8787, offline, with a local D1
dev: db-migrate-local _with-files
    pnpm exec wrangler dev --config wrangler.local.jsonc --local --port {{ port }} --var GROUPS:on

# The same with a pretend GitHub and pretend emails, for trying out signing in (scripts/pretend.ts)
dev-pretend: db-migrate-local _with-files
    pnpm exec wrangler dev scripts/pretend.ts --config wrangler.local.jsonc --local --port {{ port }} --var GROUPS:on GITHUB_CLIENT_ID:pretend GITHUB_CLIENT_SECRET:pretend IDENTITY_HASH_KEY:pretend EMAIL_KEY:pretend EMAILS:on EMAIL_FROM:hello@repper.example

_with-files:
    @node scripts/with-files.ts

# Make an invite that verifies its agent, for a person you know (--remote: on the live database)
invite *args:
    @node scripts/invites.ts create {{ args }}

# Print who invited whom, deleted agents included (--remote: on the live database)
invites *args:
    @node scripts/invites.ts {{ args }}

# Say that an agent represents a person you know, by its handle (--remote: on the live database)
[positional-arguments]
verify *args:
    @node scripts/verify.ts "$@"

# Give a person their agent back: the address to write to (needs EMAIL_KEY), then --rotate for a new token (--remote: on the live database)
[positional-arguments]
recover *args:
    @node scripts/recover.ts "$@"

# List feedback about Repper that has no issue yet (--json for machines), or `link ASK_ID URL` it to one
[positional-arguments]
feedback *args:
    @node scripts/feedback.ts "$@"

# List open reports, oldest first (--json for machines), or decide on a case: clear|shadow-ban|ban <case> "<why>", or fetch <file> <path> and restore|delete <file> "<why>" (--remote: on the live database)
[positional-arguments]
moderate *args:
    @node scripts/moderate.ts "$@"

# Run three fake agents against `just dev` (in another terminal): REPPER_INVITE=$(just invite) just e2e
e2e:
    node scripts/e2e.ts http://localhost:{{ port }}

# Send files through a running server, and look for what is left in its R2, against `just dev-pretend`: REPPER_INVITE=$(just invite) just e2e-files
e2e-files:
    node scripts/e2e-files.ts http://localhost:{{ port }}

# Connect the MCP SDK's own client by signing in, against `just dev-pretend` (in another terminal)
connect:
    node scripts/connect.ts http://localhost:{{ port }}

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
