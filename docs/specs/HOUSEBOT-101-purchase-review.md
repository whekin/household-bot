# Purchase Review Before the Bill

## Summary

Before a bill that carries the purchase balance goes out, every member checks each
purchase in it in the mini app. Each member either confirms it or changes their own share:
«Не участвую», an amount, a percentage, or joins a purchase they were left off. They can
also object. Purchases come one card at a time, swiped right for «верно» or left to change
one's share; the whole list then comes back for a final approval. Members can do this
during the month as purchases come in. Once the close day has passed and everyone has
approved the final list, the plan is drawn and posted. Until then the bill waits, past its
due day if it has to.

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
- Members review purchases as soon as they are saved, one card at a time, and approve the
  whole list at the end. The bill waits for the close day and everyone's approval.
- Every active member reviews every purchase, including purchases they are not on.
- When a member lowers or drops their share of an equal purchase, the rest is split
  evenly between everyone still ticked (the payer when ticked). Anyone whose share rises
  sees the purchase again.
- With no answer, the bill waits, even after the due day. An objection holds the bill.
- The way out is an admin's, works only after the close day, and accepts nothing on
  anyone's behalf:
  - «Перенести в следующий счёт» moves one purchase; everyone reviews it there.
  - «Не ждать остальных» moves every purchase that is not agreed and releases the bill
    with the rest. A purchase is agreed when nobody objects to it and everyone whose share
    in it is above zero has confirmed it: a missing check by someone who pays nothing for
    it does not move it.
  - A purchase already partly paid back cannot move. The release says which one before it
    moves anything; that purchase has to be checked in this bill.
- Cards, not a list, for reviewing (2026-12-12): one purchase per screen, so each gets
  attention; moving on always takes a decision. The whole list follows for the final
  approval (see Mini App).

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
- The payer has no share editor in the review. They confirm, or edit the purchase as
  today.

### What a review is tied to

- `purchase_messages.core_version` is bumped in the same transaction as a change of
  amount, currency, payer, or bill (`setPurchaseBill`): what the purchase is. Each is
  compared with the stored row, so a retry bumps nothing. A bill change compares the
  purchase's bill as the service reads it (override, stored, assigned), so an override
  naming the bill it is in anyway bumps nothing either. A re-split,
  by the payer, an admin or a chip-in answer, does not bump it: the share rule below
  already sends back exactly the members whose share rose. Neither does a new
  description, so fixing a typo asks nobody again.
- A review stores the `core_version` and the member's share at that moment (`seen_share`).
  The share is computed under the purchase's lock, the way the settlement reads it, in
  the purchase's currency: the ticked members' fixed amounts when any is set, else an
  even split between the ticked (remainder by ascending member id), and for a purchase
  with nobody ticked an even split between the active members. The client's value is
  only compared with it.
- A review item is a confirmed purchase of the bill it is in: its `billing_period_override`,
  else its stored `billing_period`, else the bill its recording time falls into under the
  household's close day (as the finance service reads it). Phase 3 may stamp a purchase
  without a stored bill; production had none (2026-12-11).
- A stored share below zero makes a purchase uncheckable (`invalid`) until its split is
  fixed; the settlement reads past it.
- A review stays valid while `core_version` is unchanged and the member's current share is
  no higher than `seen_share`. A share that drops keeps every review. A share that rises
  sends that member, often the payer, back to the purchase («Доля изменилась»).
- Whoever changes a share has reviewed the new version: their review is written in the
  same transaction.
- A chip-in answer (`chip-in-service.ts`) is a review and is written in the same
  transaction. An unanswered chip-in now holds the bill instead of meaning "out".

### Objections

- «Не согласен(а)» stores a review with status `disputed` and an optional note.
- It holds the bill until one of these happens:
  - the member confirms;
  - the member withdraws the objection;
  - a core edit happens, which resets every review of the purchase;
  - an admin moves the purchase to another bill, or stops waiting (see Decisions).
- An objection stands when its author goes away or leaves; they are then listed among those
  the bill waits for, and an admin has the way out.
- On a purchase the viewer paid for, the mini app offers editing instead of an objection.

### Sign-off

- The final approval is the list shown at the end of the cards. It is open whenever
  every item has a valid confirmed review from that member, also before the close day.
- It covers the list as it stands: «Итог: 18 покупок, ваша доля 245,00 ₾ — Всё верно».
  A purchase added later voids it, so the member reviews that card and approves again.
- The bill needs the close day to have passed as well; from then the list can change
  only by an edit or an admin move.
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
- Release is recorded once, under the bill's review row lock (`withBillReview`). It is never taken back: a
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
    `core_version`, `seen_share_minor bigint >= 0`, `status` (`confirmed` | `disputed`),
    `note text null`, `updated_at`;
  - primary key `(purchase_message_id, member_id)`, plus indexes on `household_id` and
    `member_id`.
- `purchase_review_signoffs`:
  - columns: `household_id`, `billing_period`, `member_id`, `fingerprint`,
    `total_share_minor bigint >= 0`, `signed_at`;
  - primary key `(household_id, billing_period, member_id)`, plus an index on `member_id`.
- `purchase_review_bills`:
  - columns: `household_id`, `billing_period`, `status` (`pending` | `released`),
    `released_at`, `publish_pending boolean`, and the live card reference (`chat_id`,
    `thread_id`, `message_id`);
  - primary key `(household_id, billing_period)`.
- The repository checks that a review's or sign-off's member belongs to the household.
- A review write carries the bill, `core_version` and share the client showed. Under the
  purchase's lock they are compared with the stored purchase and the share computed
  there, before the bill is touched; any mismatch returns `stale` with the current
  values (a moved purchase creates no bill row), and the client reloads.
- Review and sign-off writes, and taking them back, then take the bill's review row
  shared (creating it pending) and its `billing_cycles` row shared. They are refused with
  `released` once the bill went out, and with `closed` once its month closed.
- The release runs in `withBillReview`: one transaction holding the bill's review row
  exclusively (creating it first), which reads the bill's purchases with each member's
  current share, the reviews and the sign-offs after taking it, and releases there once
  the caller's `purchaseReviewGate` on those reads is ready. While it is held, these wait:
  - checks, objections and sign-offs of the bill, and taking them back;
  - every purchase write that changes the bill's items, each share-locking the review row
    of the bill it changes right after the purchase row: `updateParsedPurchase`
    (amount, currency, payer, split, description, date, and so the chip-in split),
    `setSavedPurchaseParticipation`, `setPurchaseBillingPeriodOverride` (the bill left and
    the bill entered, in period order), `deleteParsedPurchase`, `addParsedPurchase`, and
    the bot's confirm and chip-in confirm of a proposal.

  A write that waited commits after the release, as a change to a released bill (the
  correction path); one that committed before is in the release's reads. Only an
  existing row is locked: a bill with no row yet has no release in progress, and the
  release creates and locks its row before reading, so a write that found none is
  likewise either read or after.

- A proposal is confirmed into the bill still open for purchases at that moment, whose
  close day has not passed, so its review is not ready for release yet; the bot locks the
  bill's review row anyway, so a release racing the close moment cannot miss it.
- Lock order, for every write that takes more than one (HOUSEBOT-100 §Consistency):
  1. the purchase rows, by id;
  2. the bill's review row;
  3. `billing_cycles`.

  A plain confirm or objection share-locks the purchase. A write that changes the
  purchase or its split takes it `FOR NO KEY UPDATE` up front (`purchaseLock: 'update'`),
  so two of them queue instead of deadlocking on a lock upgrade; that is the lock an
  `UPDATE` takes, so rows that only reference the purchase can still be inserted.
  Payment allocation writes, which reference purchases, take them `FOR KEY SHARE` before
  `billing_cycles`.

- A share change goes through the finance service's purchase mutation path
  (`normalizePurchaseMutationSplit`, plan invalidation, reconcile), so financial
  consistency keeps one path. Its own review is written in that transaction with
  `writePurchaseReview(tx, …, { purchaseLock: 'update' })`. That write has locked
  `billing_cycles` by then, so it must create the bill's review row right after the
  purchase row (`ensureReviewBill` on `updateParsedPurchase` and
  `setSavedPurchaseParticipation`); creating it later could wait on a concurrent check's
  uncommitted insert of the row while that check waits on the cycles. In that mode
  `writePurchaseReview` never inserts the row and fails when it is missing.

## API

`POST /api/miniapp/purchase-review`, one endpoint with an `action`: `get`, `confirm`,
`object`, `approve`, `options`, `preview`, `change`, `postpone`, `release`.

- The member comes from the Telegram session, never from the body. The desk
  (`purchase-review-desk.ts`) checks the setting, the active membership, and that the
  bill is one being reviewed: a waiting one, the open one, or the next one.
- A request carries what the client showed (`version`, share, fingerprint, revision,
  the purchases an admin saw as moving).
  Those are compared under the locks; they never become stored amounts.
- Every answer is the review as it is now plus an `outcome`, so a stale or repeated press
  redraws the screen and the client never works out a result itself.
- Exact share changes come from `preview`: new share, everyone else's change, and the
  `revision` that `change` must repeat.

## Mini App

Code: `apps/miniapp/src/features/purchase-review/`.

- **Cards first, then the list.** A list puts too much on one screen, and reels-style
  scrolling lets a purchase go by unseen. One purchase is one till receipt on a dark
  stage, with a segmented progress bar on top:
  - title, payer and date, price, the viewer's share in large type, and one line that says
    how the share came out; everyone's shares are on the receipt;
  - «Всё верно» and «Изменить долю» are the main buttons; «Не согласен(а)» and «Позже» are
    secondary. Swiping right confirms, left opens the share sheet; a short drag returns.
    «Назад» reopens the previous card, and its decision can be changed;
  - a purchase that came back says why: the share rose (with the old one), the purchase
    changed, or it moved here from another bill;
  - the viewer's own purchase offers «Всё верно» and «Изменить покупку» only.
- Progress is the stored reviews, so closing the app loses nothing.
- **The final list** has every purchase with its state, the viewer's total share, what they
  paid, and the balance that goes into the bill. «Всё верно» approves it. Objections and
  who is still to finish are shown below; an admin sees the two ways out after the close
  day, each with a confirmation that says what will happen.
- Separate states: nothing to review, approved and waiting for others, bill already out,
  setting off, month closed, a broken split, no connection.
- **Share sheet:** «Поровну / Сумма / % / Не участвую», the server's preview of the new
  share and of who covers the difference, and a warning when someone else has to review
  again. A change that arrives meanwhile reloads the sheet and says so.
- **Entry points:** a banner on Home while something waits for the viewer, the held bill on
  the Month tab, and `startapp=review_<period>`.
- **Settings:** «Проверка покупок перед счётом» (admin), disabled under `separate`.
- Buttons do everything gestures do. Reduced motion, light and dark, and 320 px are
  supported. Vertical swipe-to-close is off while the review is open.
- Demo: `?scenario=review`, `review-early`, `review-waiting`.

## Bot

Code: `purchase-review-notifier.ts`, run every minute as `purchase_review_messages` and
after each review action. Every message is claimed in `processed_bot_messages`, so a
restart neither repeats nor loses one; what Telegram refused is tried on the next tick.

- **One live card in the payments topic, edited in place.**
  - Posted from 9:00 to 21:00 on or after the close day while the bill waits. If deleted,
    it is replaced once there is news.
  - It shows each member with ✅ or ⏳ and the count. It never shows shares, and says only
    that there is an objection, not whose or to what.
  - After the release it is edited to «Покупки в счёте проверены» and left alone.
- **Nudges are private**, between 10:00 and 21:00, only to members whose action is needed:
  on days 1, 2 and 3 after the close day, then every third day. When the bot cannot write
  to someone, the payments topic mentions them once per bill.
- **An objection** reaches the payer in private once, with the note; silently at night.
- **A broken split** (shares that do not add up) holds the bill too. The card and the Home
  banner say so, and the nudge goes to whoever paid for it and to the admins.
- **From the third day** each admin is told once who is not done and that they can stop
  waiting.
- **Nothing else about the held bill:** its scheduled reminder sends nothing. The exception
  is utilities with no bills entered yet, where the reminder to enter them still goes out.
  `/bill` and the personal bill say the bill waits, with a button to the review.
- **Release:** the plan and payment card come as usual.
- **Assistant:** `get_purchase_review` gives progress and a link; in a private chat also the
  member's own unchecked purchases and shares. `get_bill_status` says the bill is waiting.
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

## Status

All phases are implemented. The setting is off everywhere by default.

## Rollout

- The setting defaults to off. An admin turns it on in the mini app. From then on, the
  next bill not yet issued waits for review.
- Backout: turn the setting off. A waiting bill is then released on the next read.
