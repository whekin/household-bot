# Purchase Split Choice and Chip-ins

## Summary

A purchase posted in the purchases topic is split one of two ways, chosen on the
bot's proposal card before it is saved:

- **«⚖️ Поровну»**: agreed beforehand. The amount splits evenly between the ticked
  people.
- **«🤝 По желанию»**: bought without asking. The purchase is saved as a chip-in: the
  payer covers it all until others chip in. Each other member answers in the mini app
  with an equal share, an amount of their own, or «Не участвую».

With no answer, the proposal confirms itself after a day and splits evenly between the
ticked people.

The chip-in itself was added in `e5e836d` (rules in `packages/domain/src/chip-in.ts`).
This spec adds the choice at creation; before, chip-in could start only from the saved
card.

## Goals

- Make "agreed or bought without asking" a choice at the moment a purchase is posted.
- Keep one way to handle an unplanned purchase (the chip-in), not two.
- Never leave a purchase saved with the wrong split if starting the chip-in fails.

## Non-goals

- Fixed shares set by the payer from the topic. The mini app purchase form keeps
  «Суммы» and «Проценты» for that.
- Choosing the ask before saving. The default ask applies and the payer can lower it.

## Domain Rules

- Default ask: at most ⅓ of the price per person for an equal share (`DEFAULT_CHIP_IN_ASK`).
- Started from the proposal, the purchase is saved as `custom_amounts`: the payer's
  share is the full amount, and every other active member is out until they answer.
  This is what a chip-in with no answers works out to, so the first answer only adds
  to it.
- Who may start it: only the payer, and only while active, even when someone else
  posted the receipt. «Поровну» stays open to the sender, the payer or an active admin.
- The participant ticks apply only to «Поровну». Every active member can chip in,
  ticked or not.
- The purchase's bill (by confirmation time) must be the open bill or later, and that
  bill must not be closed; otherwise the proposal stays pending and the tap explains why.
- Any currency works. Custom shares are stored in the purchase's currency and the bill
  splits its converted amount in the same proportions (see Currency below).
- «🤝 По желанию» also stays on the saved card for purchases saved another way
  (mini app, auto-confirm, «Поровну»).

## Currency

- Custom shares (`custom_amounts`) are kept as entered, in the purchase's currency.
- In the bill's own currency the stored shares are the bill's shares, as they are.
- In another currency each share is converted at the purchase's own rate: the bill takes
  the part of the converted total the shares cover (converted × their sum ÷ price,
  rounded half up) and splits it by the shares as weights (`Money.splitByWeights`,
  members in id order). Shares that add up to the price, which every new save
  guarantees, split the converted total exactly.
- The payer is owed what the others owe, on the balance and on `/bill` alike.
- The ledger sends both: `shareAmount` as entered, which the mini app's edit form starts
  from, and `displayShareAmount` as the bill counts it, which the mini app shows.

## Consistency

- Confirming as a chip-in is one transaction: lock the proposal row, then the open
  bill's row and the purchase's bill row, oldest first (shared, so closing either
  waits). The open bill was looked up before the transaction, so it must still be open.
  Locks go purchase, then bill, the same order as leaving a saved purchase's split.
  Check the actor is a member, the proposal is still pending, payer and bill, then
  write the confirmation,
  billing period, split and the chip-in row together. The open period is looked up
  before the transaction, so the transaction never waits on a second pooled connection.
- Someone outside the household gets «payer only» and learns nothing about the purchase.
- Participant toggles lock the same row and check the status inside their
  transaction, so a toggle never lands on a purchase saved in the meantime.
- The first terminal action (either split button, «Отмена», or the sweeper) wins.
  A later tap, «Отмена» included, answers «Уже записано» and redraws the purchase's
  own card where it already is (`syncPurchase`); it never blanks it and never moves the
  card to the tapped message. Only the tap that saved the purchase draws the card on
  its message. A card already showing the same thing counts as redrawn.
- A toggle or payer pick redrawn after a save or a cancel puts that card back. A saved
  purchase with no card yet was saved from this proposal, so its card is drawn there.
- Starting from the saved card: if the bill closes before the payer-only split is
  saved, the start is taken back and the tap is told the bill is closed.
- Choosing the payer of a clarification rewrites participants only when it is the tap
  that moves the purchase on.

## Interfaces and Contracts

- Callback `purchase:chipin:<purchaseMessageId>` next to `purchase:confirm:<id>`.
- `PurchaseMessageIngestionRepository.confirmAsChipIn(id, actorTelegramUserId,
  { ask, openPeriod })` returns the confirm result, or `payer_only` / `closed`.
- After success the card is replaced through `replaceExistingPurchaseMessage`, which
  renders the chip-in card with «🤝 Скинуться» (`startapp=chipin_<id>`).
- Audit event `purchase.confirmed` with `metadata.chipIn = true`.

## Test plan

- Bot: the proposal keyboard; a chip-in tap (default ask, open bill passed through,
  toast, card redrawn); payer-only and no-open-bill alerts; late taps only resync the
  purchase's own card; toggle and payer redraws restore a saved or cancelled card.
- DB: chip-in save writes status, split, shares and ask; refused for non-payer,
  outsider, no open bill, and a closed bill; a purchase in dollars going into a bill not
  opened yet saves; a failing write rolls everything back; competing chip-in, confirm,
  cancel and toggle end with one outcome.
- Application: a $10.01 purchase on a ₾ bill: no answers, nobody owes; Bob chips in
  $5.00, and the ₾27.03 total splits ₾13.50 for Bob and ₾13.53 for the payer, shown as
  both $ and ₾ in the ledger. Mini app: shows the ₾ share and edits the $ one.
- Domain: 10.01 ₾ started from the proposal is all on the payer; with three others on
  equal it is 2.50 ₾ each and 2.51 ₾ for the payer.
