# Household Chores

## Summary

A chore is one thing the house does now and then: «Поменять губку» every two weeks,
«Почистить двор от снега» once. When it is due, the bot posts one message in the
chores topic (the main chat without one) with a «Готово» button. Whoever taps it is recorded, and the next due
date counts from that day. The mini app lists the chores by due date and answers
"when did we last do it, and who?".

It replaces the shared routines of HOUSEBOT-093 (removed with this change; see git
history), which were built around feeding kittens: daily cards, weekday grids, time windows,
claims, quick actions and per-list topics. The household's only list was paused once the
kittens left, and its machinery is removed.

## Goals

- Creating «Поменять губку раз в 2 недели» takes: open, type the title, save.
- A chore done late or early moves the next date: it counts from when it was done.
- The group sees a chore once, when it comes due; nobody is reminded twice for the same date.
- The mini app shows what is due, what is overdue, and who did each chore last.

## Non-goals

- Daily checklists, times of day, weekday schedules, claims, quick actions.
- A history of every completion: each chore keeps only its last one.
- Shopping lists: what someone buys goes into Purchases.
- Assigning chores to people or taking turns.

## Scope

- In: chores table, domain rules, a tick that posts due chores, the «Готово» button,
  the mini app screen and Home card, removal of routines code, data and docs.
- Out: private messages, per-member subscriptions, editing the posted message's text
  after the chore itself is edited.

## Domain Rules

- Title: 1–60 characters on one line.
- Repeat: every N days, 1–365, or once (`intervalDays = null`).
- Due date: a local date in the household timezone.
- Done on day D: a repeating chore becomes due on D + N; a one-off chore is deleted.
  The member and the moment are kept as its last completion.
- A chore is overdue once its due date has passed, due on its due date, upcoming before.
- A household has at most 30 chores, checked under a household lock.
- Any active member may add, edit, delete and complete chores.

## Delivery

- Every background tick, for each household between 10:00 and 21:00 local time:
  each chore due today or earlier that was not posted for its current due date is posted
  to the `reminders` topic (the main chat when none is bound).
- The post date is claimed before sending. A send Telegram rejects releases the claim
  for the next tick; an ambiguous failure keeps it. A missed reminder beats a double one.
- An overdue chore is not posted again. It stays overdue in the mini app.
- «Готово» completes the chore under a row lock, only while what was pressed still
  stands: the post claim its button carries for a group tap (also while the send is still
  being recorded), the row version for the mini app. A second press, an old message or a stale row answers
  that it was already done.
- An edit saves only over the version the editor opened.
- Each post claim has its own ID, so a slow send never stores into or releases a newer one.
- Moving a chore's due date or deleting it takes the button off its posted message; so does
  a message whose send finished after the chore was already done.
- Completing a chore (button or mini app) edits its posted message into the done line:
  «✅ Поменять губку — Стас · следующий раз 22 декабря».

## Interfaces and Contracts

- Table `household_chores`: `id`, `household_id`, `title`, `interval_days` (nullable),
  `due_date` (date), `version`, `last_done_at`, `last_done_by_member_id`,
  `posted_claim_id`, `posted_due_date`, `posted_chat_id`, `posted_message_id`, `created_at`, `updated_at`.
  `posted_*` always belongs to the current due date and is cleared when settled or retired.
- `POST /api/miniapp/chores` with `operation`: `list`, `save` (`id?`, `title`,
  `intervalDays | null`, `dueDate`; an edit adds `id` and `version`), `delete` (`id`),
  `done` (`id`, `version`). Each chore in the answer carries `lastDoneDate`, the household's
  local date of the last completion.
  Malformed input answers 400.
  Every answer is the fresh list.
- Callback data `chore:done:<id>:<claim>`, where `<claim>` is the post's 16-hex claim ID.

## Mini app

- House tab entry «Дела по дому»; Home shows chores due or overdue with a done button and
  hides itself when nothing is due.
- Screen: chores by due date. Each row: title, when it is due («сегодня», «через 5 дней»,
  «просрочено на 3 дня»), how often, and who did it last.
- Editor sheet: «Что сделать?» (autofocused), «Как часто» — «Один раз», «Неделя»,
  «2 недели» (default), «Месяц», «Другое» (every N days) — and «Когда напомнить»,
  defaulting to one interval from today (tomorrow for a one-off). Delete in edit mode.

## Migration

- Drop `household_routines`. The paused kittens list and its 25 marks are deleted, by
  decision of the household on 2026-12-08.

## Test plan

- Domain: next due date, state and day counts, title and interval validation.
- Delivery: posts only in the window, once per due date, releases a rejected claim,
  keeps an ambiguous one, uses the chores topic or the main chat.
- Completion: stale due date is refused, one-off chores are deleted, the message is edited.
