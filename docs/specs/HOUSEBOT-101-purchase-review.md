# Purchase Review Before the Bill

## Summary

Before a bill that carries the purchase balance goes out, every member checks each
purchase in it in the mini app. Each member either confirms it or changes their own share:
«Не участвую», an amount, a percentage, or joins a purchase they were left off. They can
also object. Members review purchases during the month as they come in. After the close
day each member signs off the whole list once more. Only then is the plan drawn and
posted. Until then the bill waits, past its due day if it has to.

A household setting turns this on: «Проверка покупок перед счётом».

## Goals

- The review shows plainly how each member's purchase balance is formed: for every
  purchase, who paid, each member's share, and what it adds to or takes from the viewer's
  balance, adding up to the purchase line of the bill.
- Members can change their mind about a purchase until the bill is released.
- Nobody pays for a purchase they did not agree to, and nobody is left off one by mistake.
- Changing your own share takes one sheet: no asking the payer to edit the purchase.
- On the close day most purchases are already checked. What is left is a short final pass.
- The group can always see what the bill is waiting for, and who it is waiting on.

## Non-goals

- Reviewing utility bills or rent. Only shared purchases are reviewed.
- Automatic acceptance on silence. The bill waits for everyone.
- Changing someone else's share from the review. The payer edits the purchase as today.
- Changing shares through the assistant (later; it only reports status here).

## Decisions (owner, 2026-12-11)

- Each purchase is reviewed on its own; there is no "accept all" button.
- Members review purchases as soon as they are saved, and sign off the whole list after
  the close day.
- Every active member reviews every purchase, including purchases they are not on.
- When a member lowers or drops their share of an equal purchase, the rest is split
  evenly between everyone still ticked (the payer when ticked). Anyone whose share rises
  sees the purchase again.
- With no answer, the bill waits, even after the due day. An objection holds the bill.
- An admin may move a stuck purchase to the next bill. This is the only way out, and it
  accepts nothing without a review. Today «перенести в другой счёт» (`setPurchaseBill`)
  only pulls a purchase from a later bill into the open one and back, so phase 4 adds
  "postpone to the next bill" for a purchase that belongs to the waiting bill.
- A list, not swipe cards (see Mini App).

## Which bill is reviewed

- A purchase goes into the bill given by `billing_period_override ?? billing_period`.
  With close day 1, a purchase confirmed in November goes into the December bill
  (`packages/domain/src/billing-period.ts`).
- The policy names the bill that carries the purchase balance
  (`paymentBalanceAdjustmentPolicy`):
  - `utilities`: the utilities plan of that bill;
  - `rent`: the rent cards of that bill;
  - `separate`: no bill carries it, so the review does not apply. With this policy the
    setting is off and cannot be turned on; the mini app says why.
- Items are the confirmed shared purchases of that bill. Transfers and contributions
  are not items.

## Domain Rules

### Who reviews

- Every member with status `active` when the list is read.
- Members who are `away` or `left` are not required. Their recorded shares stand.
- A member who joins mid-review is required for every item from then on.

### Shares

- Each member except the payer asks for one position on a purchase: `equal`, an amount,
  or `out` (`changeOwnPurchasePosition` in `packages/domain/src/purchase-review.ts`).
- On an equal purchase, the rest splits evenly between everyone still ticked: the
  payer when ticked. A payer who bought for the others stays out. When nobody is left,
  the payer keeps it all.
- Rounding:
  - An equal purchase with someone set to `out` stays in `equal` mode with that member's
    `included` cleared, so the existing remainder rule (ascending member id,
    HOUSEBOT-096) still applies.
  - Once any amount is fixed, the purchase is stored as `custom_amounts`. The payer, when
    ticked, takes the leftover minor units; otherwise they go by ascending member id.
- A percentage is a way to enter an amount: `floor(total × basisPoints / 10000)`. The sheet
  shows the exact amount before saving, and the amount is what is stored.
- Amounts are entered in the purchase's currency, as `custom_amounts` already stores
  them (HOUSEBOT-100 §Currency). The sheet also shows the bill-currency equivalent.
- Fixed amounts may not add up to more than the price. The payer's share never goes
  below zero.
- On a purchase with fixed amounts (set by the payer, or after someone fixed theirs),
  a change to one member's amount is covered by the payer: the others' amounts stay as
  they agreed. «Поровну» there is a preset the sheet turns into an amount.
- A purchase saved without participant rows is split between whoever is active when it
  is read, so a member going away would move everyone's share. The first review of such
  a purchase writes its rows out as they stand (an equal split of the active members),
  and from then on it changes only by a review or an edit.
- A chip-in purchase changes through its chip-in answer (`setChipInChoice`): the
  answer's `equal` / amount / declined are the review's positions. The chip-in service
  rebuilds the split from the answers, so a share written any other way would be lost.
- A split names the payer, and the finance service refuses a split whose payer is not
  active. When the payer is away or has left, members can only confirm or object; an
  admin moves the purchase if it holds the bill.
- The payer has no share editor in the review. They confirm, or object and edit the
  purchase as today.

### What a review is tied to

- `purchase_messages.core_version` is bumped in the same transaction as any of these
  changes:
  - amount, currency, payer, or bill (`setPurchaseBill`);
  - an admin or payer re-split.
- A review stores the `core_version` and the member's share at that moment (`seen_share`).
- A review stays valid while `core_version` is unchanged and the member's current share is
  no higher than `seen_share`. A share that drops keeps every review. A share that rises
  sends that member, often the payer, back to the purchase («Доля изменилась»).
- Whoever changes a share has reviewed the new version: their review is written in the
  same transaction.
- A chip-in answer (`chip-in-service.ts`) is a review and is written in the same
  transaction. An unanswered chip-in now holds the bill instead of meaning "out".

### Objections

- «Не согласен» stores a review with status `disputed` and an optional note.
- It holds the bill until one of these happens:
  - the member confirms;
  - the member withdraws the objection;
  - a core edit happens, which resets every review of the purchase;
  - an admin moves the purchase to another bill.

### Sign-off

- Sign-off opens once the bill's purchases are fixed: after the close day, when no new
  purchase can enter the bill except by an admin move.
- It opens only when every item has a valid confirmed review from that member.
- Each member signs off once: «Итог: 18 покупок, ваша доля 245,00 ₾ — Всё верно».
- A sign-off stores the item set's fingerprint (sorted `purchase id:core_version`) and the
  member's total share.
- It becomes invalid when the fingerprint changes or the member's total share rises.

### The gate

- The bill is **released** when all of these hold:
  - the setting is on, and the policy is not `separate`;
  - every item has a valid confirmed review from every required member;
  - no objection is open;
  - every required member has a valid sign-off.
- A bill with no items is released on the close day without sign-off.
- Release is recorded once, under the household's bill lock. It is never taken back: a
  later purchase change goes through the existing correction path (HOUSEBOT-096).
- Turning the setting on applies from the first bill not yet issued. A plan that is
  already issued or locked by payments is never held back.

## What waits, and what does not

- **Always allowed:**
  - entering utility bills, by hand or screenshot;
  - recording actual payments and contributions;
  - editing purchases;
  - reading the dashboard.
- **Waits under `utilities`:**
  - drawing and persisting the utilities plan: the dashboard passes `readOnly` to
    `ensureUtilityBillingPlan` while the bill's review is pending;
  - the day-1 plan card, and the payment instruction card (`sendPaymentInstruction` returns
    `skipped_review_pending`);
  - the plan's payment buttons;
  - an explicit redraw;
  - `/bill` amounts. These show «ждёт проверки покупок» instead.
- **Waits under `rent`:** the `rent_warning` and `rent_due` cards. They post when the bill
  is released, if that is later than their day.
- **On release**, the same sequence as after bill entry runs, idempotently by the plan's
  `sourceKey`: draw the plan, refresh the live cards, then send the payment instruction.
- The intent to publish is stored on the review row, so a day-1 dispatch that ran while
  the bill was waiting cannot swallow it.

## Data Model Changes

- `household_billing_settings.purchase_review_enabled boolean not null default false`.
- `purchase_messages.core_version integer not null default 1`.
- `purchase_reviews`:
  - columns: `purchase_message_id` (FK, cascade), `member_id` (FK), `household_id`,
    `core_version`, `seen_share_minor bigint`, `status` (`confirmed` | `disputed`),
    `note text null`, `updated_at`;
  - primary key `(purchase_message_id, member_id)`, plus an index on `household_id`.
- `purchase_review_signoffs`:
  - columns: `household_id`, `billing_period`, `member_id`, `fingerprint`,
    `total_share_minor bigint`, `signed_at`;
  - primary key `(household_id, billing_period, member_id)`.
- `purchase_review_bills`:
  - columns: `household_id`, `billing_period`, `status` (`pending` | `released`),
    `released_at`, `publish_pending boolean`, and the live card reference (`chat_id`,
    `thread_id`, `message_id`);
  - primary key `(household_id, billing_period)`.
- Every write carries the client's `core_version` and `seen_share`. The purchase row is
  locked first, then the bill rows (HOUSEBOT-100 §Consistency). A mismatch returns
  `stale`, and the client reloads.
- A share change goes through the finance service's purchase mutation path
  (`normalizePurchaseMutationSplit`, plan invalidation, reconcile), so financial
  consistency keeps one path.

## Mini App

- **A list, not swipe cards.**
  - The work is mostly editing, not yes or no.
  - 8–18 purchases fit on one screen and can be compared.
  - A second pass touches one or two flagged items.
  - A horizontal swipe fights the iOS back gesture and Telegram's swipe-to-close.
- **Entry points:**
  - a banner on Home while something waits for the viewer;
  - the Month tab;
  - the bot button `startapp=review_<period>`.
- **Screen «Покупки в счёт за декабрь»:**
  - header «Проверили 2 из 3 · ждём: Аня»;
  - sections «Нужно проверить», «Доля изменилась», «Есть возражение», «Проверено»;
  - each row shows the title, payer, date, price and «Ваша доля: 12,50 ₾», with
    «✓» and «Изменить»;
  - a row opens to show every member's share and its effect on the viewer's balance:
    «Вы должны Ане 12,50 ₾» or, on the viewer's own purchase, «Вам вернут 25,00 ₾»;
  - a summary at the top builds the purchase balance: «Вы оплатили 180,00 ₾ · ваша доля
    245,00 ₾ · итог −65,00 ₾ в счёт». The same figure appears as the purchase line of the
    bill, so the two always agree.
- **Share sheet:**
  - modes «Поровну / Сумма / % / Не участвую», reusing `Segmented`, `AmountInput` and
    `Slider` from the chip-in sheet;
  - a live line «Остальным: Аня +2,50 ₾, Боб (оплатил) +2,50 ₾»;
  - «Сохранить» saves and confirms.
  - The payer's own purchase shows «✓» and «Не согласен» only.
- **Sign-off:** after the close day, once the viewer's items are done:
  «Итог за декабрь: 18 покупок, ваша доля 245,00 ₾» → «Всё верно».
- **Settings:** «Проверка покупок перед счётом» (admin), disabled under `separate`.
- Copy: impersonal «вы», gender-neutral, terse.

## Bot

- **A live card in the payments topic, edited in place:**
  - posted on the close day while the bill waits;
  - «Счёт за декабрь ждёт проверки покупок. Проверили 1 из 3. Ждём: Аня, Боб.»
  - with an objection: «Возражение: «Пицца» — Боб»;
  - button «Проверить покупки».
- **Nudges:** a scheduled kind `purchase_review_nudge`.
  - It runs daily at 10:00 local after the close day while the bill waits, and keeps going
    after the due day.
  - It mentions only the members who still owe a review or sign-off. It stops on release.
- **Release:** the card becomes «Все проверили — вот счёт», followed by the plan and
  payment card.
- **Assistant:**
  - `get_purchase_review_status` reports progress, who is waiting, any objections, and a
    link.
  - `get_bill_status` says the bill is waiting.
- All messages use HTML with escaped names.

## Fix First

`invalidateCurrentUtilityBillingPlan` (`finance-command-service.ts`) invalidates the open
cycle's plan, not the plan of the purchase's own bill. Editing a purchase for a later
bill therefore supersedes the current plan. It must invalidate the plan of the purchase's
bill. Reviewing during the month makes this frequent.

Plan change detection also compares only purchase ids, so a share change must invalidate
the plan explicitly.

## Edge Cases

- A purchase moved into a waiting bill becomes a new item for everyone. Moving one out
  drops its reviews from that bill.
- Concurrent confirm and edit: the second write gets `stale`. The last confirmation
  releases the bill once, under the lock.
- A closed cycle rejects review writes. Archives are untouched (HOUSEBOT-091).
- A foreign-currency purchase: the cycle's fixed rate never invalidates a review.
- A member leaving or going away mid-review stops being required. The bill may then
  release.

## Test Plan

- **Domain:**
  - `purchaseSplitShares` with opt-out, amount, percentage, opt-in, and minor-unit
    conservation;
  - review validity on share rise and fall and on core edits;
  - required reviewers, sign-off fingerprint, gate status.
- **DB integration:**
  - `stale` on concurrent writes;
  - a closed bill refuses writes;
  - a share change reconciles allocations;
  - a locked plan refuses changes;
  - the release is recorded once.
- **Application:**
  - the gate holds the plan, and the last sign-off draws it once;
  - a USD purchase on a GEL bill;
  - the `rent` policy holds the rent cards;
  - `separate` never gates.
- **Bot:**
  - the day-1 dispatch while waiting;
  - nudges go only to pending members;
  - the release publishes once.
- The existing financial-consistency, utilities-plan, chip-in and history suites must
  still pass unchanged.

## Phases

0. Fix plan invalidation to target the purchase's own bill.
1. Domain: `purchase-review.ts`.
2. DB: migration, repository, `core_version` bumps.
3. Application: review service (list, confirm, object, change share, sign off) and
   gate status on the dashboard.
4. Gate wiring: dashboard `readOnly`, publisher skip, dispatch text, rent hold,
   release and publish.
5. Mini app: review screen, share sheet, sign-off, settings toggle.
6. Bot: live card, nudges, assistant status tool.

## Rollout

- The setting defaults to off. An admin turns it on in the mini app. From then on, the
  next bill not yet issued waits for review.
- Backout: turn the setting off. A waiting bill is then released on the next read.
