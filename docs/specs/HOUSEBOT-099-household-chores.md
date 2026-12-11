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
- The group sees a chore once, when it comes due. It is asked about again at most twice,
  each as one reply under that card: «Всё ещё ждёт: X. Кто возьмётся?» when nobody has it
  2 days after it came due, and «Имя, как там «X»?» when whoever took it has not finished
  3 days after taking it. Both count from the card going up when it went up later. A chore
  given back late is asked about the next time the bot looks, once. Each is claimed before sending (`nudged_open_at`, `nudged_taker_at`), so
  it never goes twice; taking it anew or a new due date starts over.
- The mini app shows what is due, what is overdue, and who did each chore last.

## Non-goals

- Daily checklists, times of day, weekday schedules, quick actions.
- Shopping lists: what someone buys goes into Purchases.
- Assigning chores to people or taking turns (a fair suggestion may come later; the
  history below is kept for it).

## Taking a chore on

- The due card offers «Беру» and «Готово». Taking it shows «Взято: Имя · с …» with «Готово»
  and «Вернуть»; anyone may still press «Готово», and whoever presses it is credited.
- Only the member who took it gives it back; the card returns to «Беру» / «Готово».
- The mini app does the same, and can also skip this time of a repeating chore («Пропустить
  в этот раз»): it comes due one interval later and nobody is credited. Skipping is not in
  the group, so it is not the easy way out.
- `household_chore_events` keeps every taken / released / done / skipped, with who and when,
  even after a chore is deleted.

## Scope

- In: chores table, domain rules, a tick that posts due chores, the «Готово» button,
  the mini app screen and Home card, removal of routines code, data and docs.
- Out: private messages, per-member subscriptions.

## Domain Rules

- Title: 1–60 characters on one line.
- Repeat: every N days, 1–365, or once (`intervalDays = null`).
- Due date: a local date in the household timezone.
- Done on day D: a repeating chore becomes due on D + N; a one-off chore is deleted.
  The member and the moment are kept as its last completion.
- A chore is overdue once its due date has passed, due on its due date, upcoming before.
- A one-off chore may have a deadline («до 12 декабря», inclusive): on or after its due
  date, at most 366 days after it. It is due from its due date through the deadline and
  overdue only after it; lateness counts from the deadline. A repeating chore has none,
  and one that starts repeating loses it.
- A household has at most 30 chores, checked under a household lock.
- Any active member may add, edit, delete and complete chores.

## Delivery

- Every background tick, for each household between 10:00 and 21:00 local time:
  each chore due today or earlier that was not posted for its current due date is posted
  to the `chores` topic (the main chat when none is bound).
- The post date is claimed before sending. A send Telegram rejects releases the claim
  for the next tick; an ambiguous failure keeps it. A missed reminder beats a double one.
- A chore saved (mini app or assistant) due today or earlier is posted right away, in
  the background, within the same daytime hours; the claim keeps it from doubling with a
  tick. Editing a posted chore's name or deadline redraws its card.
- The card shows the deadline after the name: «🔔 Пора: <b>Купить корм</b> · до 12 декабря».
- A posted card is pinned silently while it waits and unpinned once done, skipped,
  moved or deleted. Without the right to pin, it just stays unpinned. Telegram's note of
  the bot pinning its own card («… закрепил сообщение») is deleted when Telegram delivers
  it to the bot, matched by the pinned card's message id, never by guessing ids.
- With a deadline, the open / taker nudges are asked on the deadline day instead (once
  the card has been up a day): «🔔 Сегодня последний день: X. Кто возьмётся?» /
  «Имя, сегодня последний день для «X»». A new deadline asks again.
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
  `taken_by_member_id`, `taken_at`, `posted_claim_id`, `posted_due_date`, `posted_chat_id`,
  `posted_message_id`, `created_at`, `updated_at`. `posted_*` and `taken_*` always belong to
  the current due date and are cleared when it is done, skipped or moved.
- `POST /api/miniapp/chores` with `operation`: `list`, `save` (`id?`, `title`,
  `intervalDays | null`, `dueDate`; an edit adds `id` and `version`), `delete` (`id`),
  `done`, `take`, `release`, `skip` (`id`, `version`). Each chore in the answer carries
  `lastDoneDate`, the household's local date of the last completion, and `takenByName` /
  `takenByMe`.
  Malformed input answers 400.
  Every answer is the fresh list.
- Callback data `chore:<done|take|back>:<id>:<claim>`, where `<claim>` is the post's 16-hex
  claim ID (Telegram's 64-byte limit leaves the action four letters).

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
- `0063_chore_deadline`: nullable `household_chores.deadline_date`.

## Test plan

- Domain: next due date, state and day counts, title and interval validation.
- Delivery: posts only in the window, once per due date, releases a rejected claim,
  keeps an ambiguous one, uses the chores topic or the main chat.
- Completion: stale due date is refused, one-off chores are deleted, the message is edited.

## Assistant

- The chores topic is its own role for the assistant (`Topic role: chores`). There a
  message said to the bot that names something to do («купить корм коту») is a
  `propose_chore` card at once, a one-off unless a rhythm is named.
- «до 12 декабря включительно» is the deadline, with the first day today.
- A confirmed card reads as done in the past tense: «✅ Добавлено дело «X» на 11 декабря
  · до 12 декабря», «Изменено дело …», «Удалено дело …», ««X» сделано · Имя».
