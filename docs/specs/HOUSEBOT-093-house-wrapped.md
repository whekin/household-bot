# House Wrapped

## Summary

The bot posts up to four picture cards to the main chat at 18:00 on December 31, 2026.
At midnight on January 1, 2027 it posts a greeting with a personal prediction button. Both times are in Tbilisi.

## Goals

- Numbers from the household's own data, each true and each labelled with what it covers.
- Posted once. A missed post is better than a double one.
- Nothing about debts, late payments, who paid least, absence, or who wrote anonymously.

## Non-goals

- A framework for yearly posts, storage of the statistics, or an LLM anywhere in it.

## Interfaces and Contracts

- Set both ISO instants with explicit offsets or leave both blank to disable delivery.
  The bot validates the exact instants against the reporting year. Equivalent UTC values are accepted.
  - `NEW_YEAR_WRAPPED_AT=2026-12-31T18:00:00+04:00` opens the album window.
    If that evening was missed, any time from 06:00 to 18:00 on January 1 sends the cards late,
    after the greeting's window.
  - `NEW_YEAR_GREETING_AT=2027-01-01T00:00:00+04:00` opens the greeting window.
- `NEW_YEAR_WRAPPED_QUOTE_APPROVALS`: optional private list of up to three comma-separated `UUID:SHA256` pairs. Manually vet each reply before approving its message ID and exact UTF-8 raw_text digest. Omit changed text and obvious debt or overdue reminders. Only the
  bot's replies in the household's linked group or supergroup are quoted. Private replies are excluded.
- `YearWrappedRepository.loadFacts` reads plain facts in one read-only transaction;
  `wrapped-summary.ts` decides what to tell; `wrapped-image.ts` draws it.
- `bun run ops:wrapped:git-stats [year] [ref]` rewrites `apps/bot/src/wrapped-git-stats.ts`. Its
  `year` determines facts, both delivery claims and prediction slots (2026 for this schedule).
- `bun apps/bot/src/wrapped-preview.ts --stats facts.json --out dir` draws the cards and prints
  the greeting; without `--stats` it uses a made-up house. Keep real facts outside the
  repository: it is public.
- Callback `wrapped:prediction:v1:YYYY` (catalog version and reporting year), registered whether or not the post is enabled.

## Domain Rules

- Purchases: the rule of `listParsedPurchases` (payer, amount and currency known; `parsed` or
  `confirmed`), dated by when they were bought, in household time.
- Rent: the rule in force for each billing cycle of the year. Utilities: `utility_bills` only,
  since plans and payments repeat the same money. Include zero rent and signed adjustments.
  Round card amounts to whole units, with ties away from zero.
- Rent changes are shown as agreed, in the rent's own currency: settled rent moves with the
  exchange rate every month.
- The most frequent purchase groups descriptions by their first word.
- Currencies are never added together. Amounts settle at the rate stored for their month (for a
  purchase, its bill's review rate first). Unopened cycles use the configured settlement currency. When any amount of a figure has no stored rate, that
  figure is shown as entered, one line per currency, and the dearest month is left out.
- A year that does not start in January says from which month it counts.
- Uninvited replies are an estimate: a bot message within five minutes of a member's message,
  when nobody had named the bot and the bot had been silent for five minutes before that.
  Topics with a role are left out. `@username` mentions are cut before a message is stored, so
  such calls look uninvited; the card says the count is rough.
- Nominations: the leader of each category gets it, then free categories go to runners-up who
  did enough, then warm titles with no figure. One title per active member.
- Selected quotes can stand alone without yearly statistics. The bot card keeps invited replies and quotes. Without uninvited replies it uses a neutral
  title and omits the estimate. Nominations cover the year, including chores before other data.
- Predictions are private callback alerts. A member's first draw fixes their slot for that
  household and year. New draws prefer unused slots, then slots held only by former members,
  then the least shared among current members. Returning members retain their original draw,
  even if their slot has since been reused. Keep published catalog versions unchanged, including wording and slot order.

## Data Model Changes

Migration `0068_wrapped` adds `wrapped_deliveries` (one claim per household, year and part)
and `wrapped_predictions` (one slot per household, year and member). No cards or facts are stored.

## Edge Cases and Failure Modes

- Each window lasts six hours, inclusive at the start and exclusive at the end. The album
  closes by midnight (late cards: six hours after their start) and the greeting closes at 06:00. Check after loading facts, drawing
  cards and claiming delivery. A send already in flight may finish later.
- Each part is claimed before it is sent. A Telegram refusal (4xx, including 429) releases the
  claim for retry five minutes after refusal, timed by the database across restarts. A timeout,
  a dropped connection or a 5xx keeps the claim sealed.
- A crash between the claim and the send loses that part for good, by design.
- The greeting runs independently, including on restart, without reading facts or drawing cards.
  A pending or failed album cannot delay it. The windows never overlap, so an
  album refused before midnight is not retried after it.
- The bot arms a timer for each start and checks immediately on startup. Both scheduler paths
  also check on their ordinary ticks (60 seconds by default plus processing). Neither awaits uploads.
- A card, tile or row with no data is left out. Pictographs are dropped from people's text: the
  cards have no emoji font.

## Test Plan

- Unit: summary and nominations, cross-year cutoffs, concurrent sends, restarts, failed albums, config, predictions, rendering.
- Integration: `year-wrapped-repository.integration.test.ts`, with
  `UTILITY_IMPORT_TEST_DATABASE_URL` set to a migrated database.

## Rollout Plan

- Apply the migration and deploy with the variables unset, review a preview made from real facts, review and approve any quotes, then set
  both instants together. To back out, unset both. It posts to every household with a linked chat.
