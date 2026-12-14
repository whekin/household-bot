# Household Bot Roadmap

## Vision

Build a clean, modular Telegram household finance platform with a mini app, designed for real use and portfolio-grade engineering quality.

## Principles

- Hexagonal architecture with strict ports/adapters boundaries.
- Small, composable modules and strong type safety.
- Incremental delivery with small commits and always-green CI.
- Money-safe calculations (integer minor units only).
- Pragmatic v1, explicit enterprise extensions in later phases.

## Phase 0 - Foundation

Goal: establish architecture, tooling, and delivery guardrails.

Deliverables:

- Bun workspace monorepo layout.
- TypeScript strict base config.
- Oxlint setup and formatting conventions (no semicolons).
- CI pipeline for typecheck, lint, tests, and build.
- Initial ADRs and spec template.

Exit criteria:

- Fresh clone can run quality checks with one command.
- CI passes on default branch.
- Architecture boundaries are documented.

## Phase 1 - Finance Core

Goal: implement deterministic domain logic for monthly settlements.

Deliverables:

- Domain value objects (`Money`, `BillingPeriod`, IDs).
- Settlement engine for rent + utility + purchase offsets.
- Default equal utility split, with optional day-based override.
- Domain unit tests covering edge cases.

Exit criteria:

- Settlement logic is adapter-independent.
- Domain test suite covers normal and failure paths.

## Phase 2 - Telegram Bot Core

Goal: process household activity and manage billing cycles in Telegram.

Deliverables:

- grammY bot webhook service.
- Topic listener for `Общие покупки`.
- Utility and rent commands.
- Billing cycle commands and statements.
- Idempotent message processing.

Exit criteria:

- Purchase messages are ingested and persisted.
- Monthly statement can be produced via command.

## Phase 2.5 - Multi-Household Setup

Goal: remove single-household deploy assumptions and support real Telegram group
onboarding.

Deliverables:

- Database-backed Telegram group and topic configuration.
- Group bootstrap command (`/setup`).
- Topic binding commands executed inside the target topic.
- Member DM onboarding and household linkage flow.
- Removal of household-specific runtime env requirements.

Exit criteria:

- One bot deployment can support multiple household groups.
- New households can be configured without Terraform edits or redeploy.
- Purchase and anonymous feedback topics are bound from real Telegram updates.

## Phase 3 - Reminders and Scheduling

Goal: automate key payment reminders.

Deliverables:

- Scheduled reminder delivery (now the self-hosted scheduler).
- Reminder handlers that evaluate per-household utility and rent reminder dates.
- Dedicated topic posting for reminders.

Exit criteria:

- Scheduled reminders fire reliably.
- Household billing settings control when reminders are delivered.
- Duplicate sends are prevented.

## Phase 4 - Mini App V1

Goal: deliver a usable household dashboard.

Deliverables:

- SolidJS mini app shell.
- Telegram initData verification and membership gate.
- Ledger view, balances, and settlement preview.
- RU/EN localization.

Exit criteria:

- Active group members can view current month balances.
- Financial views are consistent with bot calculations.

## Phase 5 - Anonymous Feedback + Safety

Goal: support safer household communication.

Deliverables:

- Anonymous DM flow to bot.
- Sanitized/rephrased repost to group topic.
- Rate limits and blocklist moderation.

Exit criteria:

- Sender identity is hidden from group users.
- Abuse controls prevent spam and obvious misuse.

## Phase 6 - Hardening and Portfolio Polish

Goal: production readiness and strong showcase quality.

Deliverables:

- Sentry integration and structured logging.
- Integration and end-to-end tests.
- Runbooks and operational docs.
- Architecture diagram and demo instructions.

Exit criteria:

- Incident/debug workflow is documented.
- Repo can be reviewed as a coherent system design case study.

## Household chores — in progress

Spec: [HOUSEBOT-099](specs/HOUSEBOT-099-household-chores.md). Replaces the shared routines
(HOUSEBOT-093).

- Chores repeat every N days from when they were done, or happen once.
- The bot posts a due chore once in the chores topic; «Готово» records who did it.
- Trial: the sponge as the only live chore for two cycles; if it helps nobody act and
  answers no question, delete the feature before 1.0.

## Purchase review — ready, off by default

Spec: [HOUSEBOT-101](specs/HOUSEBOT-101-purchase-review.md).

- Members check every shared purchase and approve the total before the bill goes out.
- An admin turns it on in the mini app: «Аренда, даты и платежи» → «Проверка покупок перед
  счётом». Try it for one bill, then decide whether it becomes the default.

## Deferred (Post-v1)

- House wiki pages (Wi-Fi, rules, how-to).
- Cleaning/karma workflow.
- Advanced analytics and trend insights.
- Prometheus/Grafana/Kubernetes stack.
