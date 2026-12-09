# Development Setup

## Requirements

- Bun 1.3+
- Node.js 22+

## First-time setup

```bash
bun install
```

## Workspace commands

```bash
bun run lint
bun run lint:fix
bun run format
bun run format:check
bun run typecheck
bun run test
bun run build
bun run db:generate
bun run db:check
bun run db:migrate
bun run db:seed
bun run ops:telegram:webhook info
bun run ops:deploy:smoke
```

## App commands

```bash
bun run dev:bot
bun run dev:miniapp
```

## Docker smoke commands

```bash
bun run docker:build
bun run docker:smoke
```

## Notes

- Type checking uses `tsgo` (`@typescript/native-preview`).
- Linting uses `oxlint`.
- Formatting uses `oxfmt` with no-semicolon style.
- Changes are reviewed before merge with the review loop (see AGENTS.md).
- Drizzle config is in `packages/db/drizzle.config.ts`.
- Typed environment validation lives in `packages/config/src/env.ts`.
- Copy `.env.example` to `.env` before running app/database commands.
- `bun run db:seed` refreshes the committed fixture household and is destructive for previously seeded fixture rows.
- Local bot feature flags come from env presence:
  - finance commands require `DATABASE_URL` plus household setup in Telegram via `/setup`
  - purchase ingestion requires `DATABASE_URL` plus a bound purchase topic via `/bind_purchase_topic`
  - anonymous feedback requires `DATABASE_URL` plus a bound feedback topic via `/bind_feedback_topic`
  - reminders require `DATABASE_URL` plus `SCHEDULER_SHARED_SECRET`; payment reminders
    go to the payments topic and chores to the chores topic (`/setup`), or to the main chat
  - mini app CORS can be constrained with `MINI_APP_ALLOWED_ORIGINS`
- Migration workflow is documented in `docs/runbooks/migrations.md`.
- Destructive dev reset guidance is documented in `docs/runbooks/dev-reset.md`.
- Production deploys are documented in `docs/runbooks/coolify-compose-deploy.md`.

## CI/CD

- CI runs in parallel matrix jobs on push/PR to `main`:
  - `format:check`, `lint`, `typecheck`, `test`, `build`, migration checks
  - docker image builds for `apps/bot` and `apps/miniapp` on pull requests
- Coolify deploys `main` on every push (`docker-compose.coolify.yml`); there is no CD workflow.
