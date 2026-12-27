# Household Agent: tool-calling assistant replacing the topic-processor pipeline

## Summary

Replace the single-shot LLM route classifier (`topic-processor.ts`) and the scattered
LLM reply surfaces (group branch of `dm-assistant.ts`, `openai-chat-assistant.ts` group
usage) with one agent: a wake gate that decides whether the bot should react at all,
and a tool-calling loop that answers questions from real data and performs household
actions only through gated tools. The bot talks freely when addressed, stays silent
when household members talk to each other, never fabricates state, and can record,
edit, and cancel payments and purchases via confirmation cards.

## Goals

### Early payments

- The default billing period is the current calendar month in the household timezone. Passing the rent due day makes unpaid rent overdue; it must not advance the default period or hide that month’s payment activity. Explicit next-month payments remain supported.

- Payment tools accept an explicit `period` (`YYYY-MM`). Paying before the reminder or due date is allowed.
- Payment recording and status use actual unpaid rent balances. The scheduled payment queue may hide rent before the warning day; that visibility must never be interpreted as payment completion.
- A settled default period triggers a period clarification, never an automatic advance or a change of payment kind.
- Confirmation cards display the period, and confirmation records against that exact period even after rollover.
- Current and next billing periods can be prepared using household rent defaults without replacing period overrides. Preparing next-period rent must not change the date-based default period.
- Existing periods remain addressable; unavailable past or distant future periods and invalid input produce an actionable result without recording money.
- Conversation-history search and media interpretation are outside this payment change.

### Existing goals

- Silent by default in group topics; wakes on explicit mention, reply-to-bot,
  active workflow, text address ("бот", "Кожур"), or a completed payment/purchase
  fact in the matching workflow topic.
- Continues a fresh same-member conversation after the bot replies without requiring
  another mention, while staying silent if another housemate intervenes or the next
  message is addressed to a person.
- Answers everything `/bill`-family commands can answer, from live dashboard data.
- Understands "оплатил за себя и за Алису" (multi-member payment proposal with
  per-member amounts) and "Ион оплатил аренду" (third-person payer).
- Payments: propose, confirm, cancel, edit amount, delete — writes to saved records
  gated by confirmation cards.
- Purchases: propose, confirm, cancel, edit, delete, update participants.
- Knows household settings, billing periods, due dates, payment destinations, its
  own capabilities and the command catalog.
- All state-changing or state-describing text comes from fixed locale strings or
  tool results — never free LLM prose.

## Non-goals

- DM assistant rework (done in a follow-up: DMs now run through the agent).
- Reminders-topic utility entry (kept; guided button flow) and ad-hoc
  notification parsing (done in a follow-up: replaced by the
  propose_notification tool; draft cards and buttons kept).
- Anonymous feedback flow (kept).
- New persistence layer; memory stays in-process.

## Scope

- In: new `wake-gate.ts`, `openai-tool-session.ts`, `agent-tools.ts`,
  `agent-confirmations.ts`, `household-agent.ts`; rewiring `app.ts`; deletion of
  `topic-processor.ts`, message-routing middleware inside
  `payment-topic-ingestion.ts` / `purchase-topic-ingestion.ts` (callback handlers
  and proposal builders remain), group branch of `dm-assistant.ts`,
  engagement heuristics in `conversation-orchestrator.ts`.
- Out: mini app, scheduler, miniapp API surfaces.

## Interfaces and Contracts

### Wake gate

```
assessWake({ctx-ish flags, topicRole, senderPendingAction, recentThreadMessages, messageText})
  -> { wake: boolean, reason: 'mention' | 'reply' | 'workflow' | 'classifier' | 'silent' }
```

Deterministic first (mention/reply/workflow). Otherwise one binary LLM call
(assistant model): given topic role and last ~6 thread messages, return
`{ addressedToBot: boolean, householdFact: 'payment' | 'purchase' | null }`.
`householdFact` wakes only in the matching workflow topic. Messages between
humans → silent; no weak sessions, no regex triggers.

A no-mention conversational follow-up is considered only when persisted history
ends with the same member followed immediately by the bot, within five minutes.
The wake classifier must still confirm that the new message is addressed to the
bot. An intervening housemate, stale exchange, classifier failure, or explicit
address to another member keeps the agent silent. Addressed incoming messages are
persisted before outgoing replies so equal-second Telegram timestamps retain the
correct user → bot order.

### Agent loop

OpenAI Responses API with `tools` (function calling), max 6 iterations,
`assistantModel`. Read tools return compact JSON; write tools perform their side
effect (post a proposal/confirmation card via existing builders) and return a
status object. When a write tool posted a card, the runtime suppresses additional
agent prose.

### Models and spend

All OpenAI calls (agent, wake classifier, utility screenshots) go through
`apps/bot/src/openai-client.ts`; nothing else may call the API. An admin sets two things in the
mini app, stored in `ai_settings`: the main model (Luna, Terra by default, or Sol) and the
monthly limit ($1 by default, $0.50 to $5). The policy and prices are in
`packages/domain/src/ai-budget.ts`; chat tools cannot change them.

| Share of the monthly limit | Per UTC month | Per UTC day |
| -------------------------- | ------------- | ----------- |
| Main model, up to          | 80%           | 10%         |
| Then Luna, up to           | 98%           | 15%         |
| Then replies pause         |               |             |

The last 2% are a margin: a reservation is an upper bound we cannot prove, least of all for a
screenshot, whose token rate OpenAI does not publish.

- **Reserve, then settle.** Each request, agent steps included, first records its worst-case cost
  in `ai_spend_days` (integer micro-dollars, one row per UTC day). Reading the settings and the
  spend, choosing the model and recording the cost are one transaction under a lock. The response
  settles it at that model's price, on the UTC day the request got its turn. A request OpenAI
  refuses to run (400, 401, 403, 429) is not billed, so its reservation is released. After a
  timeout, any other error or a response without usage it stays, so mistakes overcount.
- **No store, no request.** Requests reserve in turn. A statement may take 3 seconds and the
  whole step 5; then that request fails and the next one goes. A reservation or settlement whose
  outcome is unknown counts as spent.
- **Only the budget changes the model**, never an API error.
- **One model per session.** A session that moves to Luna stays there. Reasoning items of the
  previous model are replayed as they are: the API drops what the new model cannot use, while a
  function call without its reasoning may be rejected.
- **The classifier ignores the main model**: Terra within the main share, then Luna. It runs with
  reasoning effort `none`, which Sol rejects, and a payment missed there is lost silently. Keep
  other request parameters valid for all three models.
- **Worst case**: input tokens at the cache-write rate plus the full output limit. Our own prompts
  and schemas count 3 ASCII characters per token (really 3.5–4.9), chat and tool text a token per
  byte (per letter in Russian), a screenshot 6,200 tokens. From the second step the previous
  response gives the exact count, for the same model. Quoted history is clipped to 800 characters
  a message so pasted text cannot make every request dear. A request that still costs more than
  reserved logs `openai.reservation_too_small`.
- **Who hears about it.** A switch to Luna: only the operator, one plain message per day or month.
  A pause: the operator gets one `openai.day_budget_exhausted` or `openai.month_budget_exhausted`
  error, and whoever mentions the bot, replies to it or writes to it privately gets one fixed
  notice per chat and day. Other messages get silence, screenshots answer that recognition is off.
  Changed settings apply to the next request and allow all of this to be reported again. A
  switch is reported once real spend explains it, not while running requests merely hold room.
- **When OpenAI fails**, whoever spoke to the bot gets one fixed line pointing to the mini app,
  in a group at most once an hour; otherwise silence. An empty balance logs `openai.no_credit`, a
  rejected key `openai.key_rejected`; both replace the general failure alerts.
- Buttons, commands, reminders and the mini app do not depend on the budget.

`scripts/e2e/ai-models.ts` compares the three models on made-up messages. It spends real money
only with `--run`.

### Tools

Reads (wrap `FinanceCommandService` + settings):

- `get_bill_status` — dashboard summary: period, stage, totals, due dates,
  per-member remaining per kind.
- `get_payment_instructions` — rent destinations, utility categories with
  provider/link, per-member amounts due now.
- `get_household_info` — billing settings, members + statuses, topics, command
  catalog, agent capabilities.
- `list_ledger {from_period?, to_period?, kind?, member_id?, include_ids?}`: payments, purchases,
  utility bills and transfers of up to 12 months, closed ones included. Payments and bills go by
  billing month, purchases by the day they were made; money paid straight to a provider counts as
  a payment, a rounding correction does not and has its own total. Totals per member are summed
  in code and cover everything even when rows are cut
  (60 at most). The answer names the months it covered and whether it is complete: the agent may
  call something absent only for those. It shows nothing the mini app does not show every member,
  and no purchase-review objections.
- `get_bill_status {explain_member_id}` adds what one member's amount is made of, from numbers
  the finance service already computed: rent, utilities, days at home, purchases one by one,
  payments, rounding. Nothing while the bill waits for its purchase review.

Writes:

- `propose_payment {kind?, period?, payerMemberId?, memberIds?, amountMajor?, currency?}`. With no
  month named the tool takes the only one still open for the payer and everyone covered, this
  month's rent included before its reminder day; with several or none it posts nothing and the
  agent asks. Advance rent goes to a later month only once this month's is settled. →
  `maybeCreatePaymentProposalFromCandidate` (extended with explicit `memberIds`),
  existing single/multi cards + callbacks.
- `propose_purchase {payerMemberId?, items: [{description, amountMajor, currency?,
  participantMemberIds?}]}`: one card per item, five at most. All items are checked before the
  first card, and a fixed line names any item whose card failed. `purchase_messages.message_item`
  is part of the unique keys, so repeating a message cannot save an item twice; an item saved
  without its card is offered again. Several calls in one answer are joined when the payer is the
  same. Any other change a posted card left undone gets a fixed line asking to send it again,
  including a payment or purchase that was refused before the card.
- `update_payment / delete_payment / update_purchase / delete_purchase /
  set_purchase_participants {id, ...}` → generic `agent_action` confirmation card;
  executes via `FinanceCommandService` on confirm.
- `cancel_pending_proposal` — clears sender's pending payment proposal/clarification.

### Confirmation cards

New pending action type `agent_action` (ports union extended), payload
`{actionType, params, summaryText}`, 30-min TTL, callbacks
`agent:confirm:<id>` / `agent:cancel:<id>`. Only the initiating sender or an
admin may press. Executes through `FinanceCommandService`, replies with fixed
locale strings, emits audit events.

## Domain Rules

- Money in minor units end to end; amounts parsed by code, not by the model:
  an explicit amount is trusted only if the exact amount+currency appears in the
  raw message text (reuse `validatedCurrentMessageAmount` semantics).
- Proposal amounts default to member guidance (`buildMemberPaymentGuidance`);
  multi-member confirm re-derives amounts from the live dashboard (existing
  behavior preserved).
- The agent never asserts completed actions; only callback handlers report
  saved/cancelled state.
- A payment without a named month goes to the only month its payer still owes for; the bot asks
  only when several fit. The card shows the month and a person confirms it.
- The agent never consents/commits on behalf of members.
- Its scope is the household plus light banter. Code, essays, long translations, homework and
  similar requests get one short refusal, with no partial attempt and no offer to continue in
  private. It never claims that chat changed its rules or settings.
- An answer cut off by the output limit is never posted; whoever asked gets a fixed line.
- Free-form Russian replies use a relaxed, positive contemporary chat tone with mild slang and
  no full stop at the end. No smileys by default: at most one ")" in plain banter, none in an
  answer built on tool results, none while an earlier one is still in view. `agent-smileys.ts`
  enforces this on what is posted, and hides smileys in the bot's own quoted messages, because
  the model copies its older style.
- Corrected or criticised, the bot checks the data again and fixes the answer, without apologies
  or jokes about itself.
- Direct joke requests favor fresh observational or situational humor over
  stock riddles and well-known classics. Negative feedback or “another joke”
  changes both the premise and the joke structure; the bot does not promise a
  guaranteed reaction.
- Admins may add multiline household custom instructions to refine personality
  and in-jokes. These instructions are optional and cannot override tool use,
  accounting rules, confirmation gates, or factual safeguards.

## Security and Privacy

- Tools resolve the sender to a household member; non-members, former members and unregistered
  groups reach neither the classifier nor the model.
- Write tools validate target ownership (payer/sender/admin) before creating cards.
- A per-person burst limit (`assistant-state.ts`) sits in front of the spend budget.

## Observability

- Log wake decisions (`agent.wake`), tool calls with args (`agent.tool`),
  loop outcomes (`agent.reply`, `agent.silent`), and failures.

## Edge Cases and Failure Modes

- OpenAI failure/timeouts → stay silent in group (no error spam); log.
- Missing or failed wake classification → do not infer a conversational follow-up.
- Tool throwing → tool returns error status to the model; model apologizes briefly.
- Ambiguous member names → tool returns candidate list; model asks one short question.
- Unsupported currency stays a fixed-string reply (existing behavior).

## Test Plan

- Unit: wake gate (deterministic branches, classifier mocking), tool handlers
  (guards, member resolution, amount validation), confirmation card lifecycle,
  tool-session loop against a fake fetch.
- Regression fixtures from real transcripts:
  - "Оплатил за себя и за иона" → multi-member proposal card (never "отменено").
  - "Так, сегодня надо бы дооплатить" → no proposal, no save.
  - Human-to-human "Давай я твою долю оплачу…" → silent.
  - Bot joke exchange, then same member says "Давай другой анекдот" → continue.
  - The follow-up request includes the previous bot attempt in model context;
    joke policy requires a different premise and structure after negative feedback.
  - Another housemate intervenes, or the same member addresses a housemate → silent.
  - "А как мне оплачивать и что?" (mention) → instructions from
    `get_payment_instructions`, no invented facts.
  - "Ион оплатил аренду" → third-person proposal for Ion.

## Acceptance Criteria

- [ ] Topic processor deleted; no `TOPIC_PROCESSOR_MODEL` config.
- [ ] Group messages in bound topics flow through wake gate + agent only.
- [ ] All writes gated by cards; no direct saves from free text.
- [ ] Quality gates pass.

## Rollout Plan

- Single household deployment; no flag. Backout = git revert.
