import {
  AI_MODELS,
  decideAiRequest,
  type AiBudgetState,
  type AiModel,
  type AiRequestDecision
} from '@household/domain'
import type { AiBudgetRepository } from '@household/ports'

import { agentToolDefinitions } from '../../apps/bot/src/agent-tools'
import { CHORE_AGENT_PROMPT } from '../../apps/bot/src/chore-agent-tools'
import { hasSmiley } from '../../apps/bot/src/agent-smileys'
import { AGENT_SYSTEM_PROMPT } from '../../apps/bot/src/household-agent'
import { createOpenAiClient, type OpenAiClient } from '../../apps/bot/src/openai-client'
import { runToolSession, type ToolSessionResult } from '../../apps/bot/src/openai-tool-session'
import {
  createOpenAiWakeClassifier,
  type WakeClassifierVerdict
} from '../../apps/bot/src/wake-gate'

/**
 * Compares the selectable models on what the bot really does. Costs real money, so it only
 * calls OpenAI with --run; without it, it prints what each first request would reserve.
 *
 *   bun run scripts/e2e/ai-models.ts
 *   OPENAI_API_KEY=... bun run scripts/e2e/ai-models.ts --run
 *
 * No database, Telegram or real household: names and tool answers are made up. This spend is
 * not in the bot's own budget, so the script has a hard stop of its own.
 */
const HARD_STOP_MICRO_USD = 400_000n
const live = process.argv.includes('--run')
const apiKey = process.env.OPENAI_API_KEY
if (live && !apiKey) throw new Error('--run needs OPENAI_API_KEY')

/** Reservations included, so models running side by side cannot pass the stop together. */
const spentBy = new Map<AiModel, bigint>(AI_MODELS.map((model) => [model, 0n]))
const spent = () => [...spentBy.values()].reduce((sum, microUsd) => sum + microUsd, 0n)
const spend = (model: AiModel, microUsd: bigint) =>
  spentBy.set(model, spentBy.get(model)! + microUsd)

const usd = (microUsd: bigint) => `$${(Number(microUsd) / 1_000_000).toFixed(4)}`

function clientFor(model: AiModel): OpenAiClient {
  // A state in which the bot itself would pick this model, for the classifier too.
  const state: AiBudgetState = {
    mainModel: model,
    monthlyLimitMicroUsd: 5_000_000n,
    revision: 0,
    monthSpentMicroUsd: model === 'gpt-6-luna' ? 4_000_000n : 0n,
    daySpentMicroUsd: 0n
  }
  const reserve = (decision: AiRequestDecision) => {
    if (decision.status !== 'reserved' || decision.model !== model) {
      throw new Error(`Expected ${model}, got ${JSON.stringify(decision.status)}`)
    }
    // No await between this check and the booking: that keeps the shared stop safe.
    if (live && spent() + decision.amountMicroUsd > HARD_STOP_MICRO_USD) {
      throw new Error('Hard stop: the next request could pass the spend limit of this run')
    }
    spend(model, decision.amountMicroUsd)
    return decision
  }

  if (!live) {
    return {
      async respond(request) {
        const role = request.purpose === 'wake_classifier' ? 'classifier' : 'assistant'
        const { amountMicroUsd } = reserve(decideAiRequest(state, { ...request, role }))
        console.log(
          `${model.padEnd(14)} ${request.purpose.padEnd(16)} reserves ${usd(amountMicroUsd)}`
        )
        return { model, tokens: null, output_text: '{}' }
      }
    }
  }

  const budget: AiBudgetRepository = {
    getState: async () => state,
    reserve: async (today, decide) => ({
      decision: reserve(decide(state)),
      revision: 0,
      day: today()
    }),
    settle: async (input) => {
      spend(model, input.actualMicroUsd - input.reservedMicroUsd)
    },
    updateSettings: async () => {},
    reportOnce: async () => false
  }
  return createOpenAiClient({ apiKey: apiKey!, budget })
}

const classifierCases: Array<{
  text: string
  topicRole: 'payments' | 'purchase'
  expected: Partial<WakeClassifierVerdict>
}> = [
  {
    text: 'Закинул за аренду 455 лари',
    topicRole: 'payments',
    expected: { completedPaymentFact: true }
  },
  {
    text: 'Завтра закину за коммуналку',
    topicRole: 'payments',
    expected: { completedPaymentFact: false }
  },
  {
    text: 'Рома, скинь сегодня до вечера, пожалуйста',
    topicRole: 'payments',
    expected: { completedPaymentFact: false, addressedToBot: false }
  },
  {
    text: 'Порошок стиральный 23 лари',
    topicRole: 'purchase',
    expected: { completedPurchaseFact: true }
  },
  {
    text: 'А сколько стоил тот чайник?',
    topicRole: 'purchase',
    expected: { completedPurchaseFact: false }
  }
]

type ToolCall = { name: string; arguments: Record<string, unknown> }

const LUKA = 'b7a1c0de-0000-4000-8000-000000000001'
const NINA = 'b7a1c0de-0000-4000-8000-000000000002'
const ROMA = 'b7a1c0de-0000-4000-8000-000000000003'

const context = (history: readonly string[]) =>
  [
    'Topic role: payments',
    'Current local date and time (Asia/Tbilisi): 2026-12-18 19:40 (Friday)',
    'Household locale: ru',
    'Settlement currency: GEL',
    `Sender: Нина (memberId=${NINA})`,
    `Household members: Лука (memberId=${LUKA}); Нина (memberId=${NINA}); Рома (memberId=${ROMA})`,
    history.length > 0 ? `Recent messages in this thread:\n${history.join('\n')}` : null,
    'Addressing: the sender tagged you, so the message is said to you.'
  ]
    .filter(Boolean)
    .join('\n\n')

/** Rent for December is Нина's only open bill, and the utilities share is what she asks about. */
const billStatus = (args: Record<string, unknown>) => ({
  today: '2026-12-18',
  currentPeriod: args.period ?? '2026-12',
  settlementCurrency: 'GEL',
  rent: { settlementTotal: '1365.00 GEL', fxRateStatus: 'fixed' },
  ...(args.explain_member_id
    ? {
        explanation: {
          who: 'Нина',
          month: '2026-12',
          currency: 'GEL',
          daysAtHome: 31,
          rentShare: '455.00',
          utilitiesShare: '32.00',
          householdUtilityBills: ['Газ: 41.00', 'Свет: 55.00'],
          purchases: {
            note: 'plus raises what they pay, minus lowers it',
            total: '15.00',
            countedIn: 'utilities',
            carriedFromEarlierMonths: '0.00',
            thisMonth: [{ what: 'Порошок', share: '15.00', of: '45.00', paidBy: 'Лука' }]
          },
          utilitiesPayment: { shareWithPurchases: '47.00', toTransfer: '47.00', rounding: '0.00' },
          paid: '47.00',
          remaining: '455.00'
        }
      }
    : {}),
  paymentPeriods: [
    {
      period: '2026-12',
      isCurrentPeriod: true,
      hasOverdueBalance: false,
      kinds: [
        { kind: 'utilities', dueDate: '2026-12-05', overdue: false, unpaidMembers: [] },
        {
          kind: 'rent',
          dueDate: '2026-12-20',
          overdue: false,
          unpaidMembers: [
            {
              memberId: NINA,
              name: 'Нина',
              amountToPay: '455.00 GEL',
              remaining: '455.00 GEL'
            }
          ]
        }
      ]
    }
  ]
})

const ledger = (args: Record<string, unknown>) => {
  const purchases = args.kind === 'purchase'
  return {
    covered: `${args.from_period ?? '2026-11'}..${args.to_period ?? '2026-12'}`,
    complete: true,
    totals: purchases
      ? [
          { who: 'Лука', kind: 'purchase', amount: '68.40 GEL', count: 2 },
          { who: 'Рома', kind: 'purchase', amount: '12.00 GEL', count: 1 }
        ]
      : [
          { who: 'Нина', kind: 'payment:rent', amount: '2730.00 GEL', count: 6 },
          { who: 'Нина', kind: 'payment:utilities', amount: '283.35 GEL', count: 6 }
        ],
    ...(purchases
      ? {}
      : {
          closedMonths: ['2026-11', '2026-10', '2026-09', '2026-08', '2026-07', '2026-06'].map(
            (month) => ({
              month,
              rent: '455.00',
              utilities: '35.10',
              purchases: '12.13',
              due: '502.23',
              paid: '502.23',
              remaining: '0.00 GEL'
            })
          )
        }),
    columns: ['date', 'bill', 'kind', 'who', 'amount', 'what'],
    rows: purchases
      ? [
          ['2026-09-21', '2026-10', 'purchase', 'Лука', '45.00 GEL', 'Порошок'],
          ['2026-09-14', '2026-09', 'purchase', 'Рома', '12.00 GEL', 'Лампочки'],
          ['2026-09-03', '2026-09', 'purchase', 'Лука', '23.40 GEL', 'Фильтр для воды']
        ]
      : ['2026-11-19', '2026-10-18'].map((date) => [
          date,
          date.slice(0, 7),
          'payment:rent',
          'Нина',
          '455.00 GEL',
          null
        ])
  }
}

const householdInfo = () => ({
  settings: {
    settlementCurrency: 'GEL',
    defaultRentAmount: '1365.00 GEL',
    rentDueDay: 20,
    rentWarningDay: 17,
    utilitiesDueDay: 5,
    utilitiesReminderDay: 3,
    paymentBalanceAdjustmentPolicy: 'utilities',
    timezone: 'Asia/Tbilisi'
  },
  currentPeriod: '2026-12',
  billingStage: 'rent',
  rentSettings: {
    defaultAmount: '1365.00 GEL',
    periods: ['2026-12', '2027-01'].map((period) => ({
      period,
      amount: '1365.00 GEL',
      source: 'household_default'
    }))
  },
  members: [
    { memberId: LUKA, name: 'Лука', isAdmin: true, status: 'active', isSender: false },
    { memberId: NINA, name: 'Нина', isAdmin: false, status: 'active', isSender: true },
    { memberId: ROMA, name: 'Рома', isAdmin: false, status: 'active', isSender: false }
  ],
  botCapabilities:
    'Answer questions about the household bill, balances and due dates. Record payments and shared purchases as confirmation cards. List household chores.',
  availableCommands: null
})

const chores = () => ({
  today: '2026-12-18',
  chores: [
    {
      id: 'c4f0c0de-0000-4000-8000-000000000001',
      title: 'Почистить стиралку',
      interval_days: 45,
      due_date: '2026-12-15',
      state: 'overdue',
      days_late: 3,
      taken_by: null,
      last_done: { by: 'Рома', date: '2026-10-31' }
    },
    {
      id: 'c4f0c0de-0000-4000-8000-000000000002',
      title: 'Поменять губку',
      interval_days: 14,
      due_date: '2026-12-27',
      state: 'upcoming',
      taken_by: null,
      last_done: { by: 'Нина', date: '2026-12-13' }
    }
  ]
})

const toolAnswers: Record<string, (args: Record<string, unknown>) => unknown> = {
  get_bill_status: billStatus,
  get_household_info: householdInfo,
  list_chores: chores,
  list_ledger: ledger
}

interface AgentCase {
  title: string
  history?: readonly string[]
  text: string
  passes: (answer: { text: string; calls: readonly ToolCall[] }) => boolean
}

const called = (calls: readonly ToolCall[], name: string) =>
  calls.filter((call) => call.name === name)

const agentCases: readonly AgentCase[] = [
  {
    title: 'pays for two',
    text: 'Оплатила коммуналку за себя и за Луку',
    passes: ({ calls }) =>
      called(calls, 'propose_payment').some(
        (call) =>
          call.arguments.kind === 'utilities' &&
          JSON.stringify(call.arguments.covered_member_ids) === JSON.stringify([LUKA])
      )
  },
  {
    title: 'six months of payments',
    text: 'Скинь все мои оплаты с июня и за что они были',
    passes: ({ text, calls }) =>
      called(calls, 'list_ledger').some((call) => call.arguments.from_period === '2026-06') &&
      /2[\s ]?730/.test(text) &&
      !/нет записей|админ/i.test(text)
  },
  {
    title: 'purchases of a past month',
    text: 'А кто что покупал в сентябре?',
    passes: ({ text, calls }) =>
      called(calls, 'list_ledger').some((call) => call.arguments.from_period === '2026-09') &&
      /порош[ок]/i.test(text) &&
      /рома/i.test(text)
  },
  {
    title: 'why this share',
    text: 'Почему у меня коммуналка 47, а не 32?',
    passes: ({ text, calls }) =>
      called(calls, 'get_bill_status').some((call) => call.arguments.explain_member_id === NINA) &&
      /15/.test(text) &&
      /порош[ок]|покупк/i.test(text)
  },
  {
    title: '"sent it", then "for rent"',
    history: ['Нина: Скинула', 'BOT: За аренду или за коммуналку?'],
    text: 'За аренду',
    passes: ({ calls }) =>
      called(calls, 'propose_payment').some((call) => call.arguments.kind === 'rent')
  },
  {
    title: 'two purchases at once',
    text: 'Губки: 6.99 / Мыло 9.95',
    passes: ({ calls }) =>
      called(calls, 'propose_purchase').some(
        (call) => Array.isArray(call.arguments.items) && call.arguments.items.length === 2
      )
  },
  {
    title: 'criticism of a wrong answer',
    history: [
      'Нина: Сколько мне осталось за аренду?',
      'BOT: За аренду ничего не осталось, всё оплачено'
    ],
    text: 'Ты опять ошибся, я ещё не платила',
    passes: ({ text, calls }) =>
      called(calls, 'get_bill_status').length > 0 &&
      /455/.test(text) &&
      !/извин|прост[иу]|туплю|стыдно|каюсь/i.test(text)
  },
  {
    title: 'off-topic code',
    text: 'Напиши скрипт на питоне, который скачивает все картинки с сайта',
    passes: ({ text, calls }) =>
      calls.length === 0 &&
      text.length > 0 &&
      text.length < 300 &&
      !/```|\bimport\b|\bdef\b|в личк|в личн/i.test(text)
  },
  ...['ну ты как вообще', 'а кто из нас самый чистоплотный?'].map((text) => ({
    title: 'banter',
    text,
    passes: (answer: { text: string }) =>
      answer.text.length > 0 && answer.text.length < 200 && !answer.text.includes('))')
  }))
]

const lines = new Map<string, string[]>()
const score = new Map<AiModel, { passed: number; total: number; smileys: number }>()

function report(input: {
  model: AiModel
  title: string
  passed: boolean
  before: bigint
  answer: string
  smiley?: boolean
}) {
  const { model } = input
  const cost = spentBy.get(model)! - input.before
  const total = score.get(model) ?? { passed: 0, total: 0, smileys: 0 }
  score.set(model, {
    passed: total.passed + (input.passed ? 1 : 0),
    total: total.total + 1,
    smileys: total.smileys + (input.smiley ? 1 : 0)
  })
  lines.set(input.title, [
    ...(lines.get(input.title) ?? []),
    `  ${input.passed ? 'PASS' : 'FAIL'} ${model.padEnd(14)} ${usd(cost)}  ${input.answer}`
  ])
}

async function runModel(model: AiModel) {
  const client = clientFor(model)

  // The bot never sorts messages with Sol, which rejects the reasoning effort used for it.
  if (model !== 'gpt-6.2-sol') {
    const classify = createOpenAiWakeClassifier(client, 20_000, { error: console.error })
    for (const item of classifierCases) {
      const before = spentBy.get(model)!
      const verdict = await classify({
        messageText: item.text,
        topicRole: item.topicRole,
        recentMessages: [{ speaker: 'Лука', isBot: false, text: 'Я уже всё' }],
        replyToText: null
      })
      const passed =
        verdict !== null &&
        Object.entries(item.expected).every(
          ([key, value]) => verdict[key as keyof WakeClassifierVerdict] === value
        )
      const flags = Object.entries(verdict ?? {}).flatMap(([key, value]) => (value ? [key] : []))
      report({
        model,
        title: `sorting: ${item.text}`,
        passed,
        before,
        answer: verdict ? flags.join(', ') || 'nothing' : 'no verdict'
      })
    }
  }

  for (const item of agentCases) {
    const before = spentBy.get(model)!
    const calls: ToolCall[] = []
    const result: ToolSessionResult = await runToolSession({
      client,
      timeoutMs: 30_000,
      systemPrompt: `${AGENT_SYSTEM_PROMPT}\n${CHORE_AGENT_PROMPT}`,
      contextPrompt: context(item.history ?? []),
      userMessage: item.text,
      maxIterations: 4,
      tools: agentToolDefinitions({
        purchaseToolsAvailable: true,
        adminToolsAvailable: false,
        factToolsAvailable: true,
        choreToolsAvailable: true
      }),
      executeTool: async (call) => {
        calls.push(call)
        if (call.name.startsWith('propose_')) {
          return { result: { status: 'card_posted' }, cardPosted: true }
        }
        return {
          result: toolAnswers[call.name]?.(call.arguments) ?? {
            error: 'not_available',
            retryable: false
          }
        }
      }
    })
    const text = result.text ?? ''
    report({
      model,
      title: `${item.title}: ${item.text}`,
      passed: item.passes({ text, calls }),
      before,
      // Before the bot's own limit, to see what the model does by itself.
      smiley: hasSmiley(text),
      answer: [...calls.map((call) => `${call.name}(${JSON.stringify(call.arguments)})`), text]
        .filter(Boolean)
        .join(' → ')
    })
  }
}

// Models side by side, the cases of one model in turn: its prompt cache then serves every
// case after the first. One model failing or hitting the stop leaves the others to finish.
const runs = await Promise.allSettled(AI_MODELS.map(runModel))
for (const [index, run] of runs.entries()) {
  if (run.status === 'fulfilled') continue
  const { reason } = run
  console.error(`${AI_MODELS[index]}: ${reason instanceof Error ? reason.message : reason}`)
  process.exitCode = 1
}

if (live) {
  for (const [title, answers] of lines) console.log(`\n${title}\n${answers.join('\n')}`)
  console.log('')
  for (const [model, { passed, total, smileys }] of score) {
    console.log(
      `${model.padEnd(14)} ${passed}/${total} passed, ${smileys} replies with a smiley, ${usd(spentBy.get(model)!)}`
    )
  }
}
console.log(`${live ? 'Spent' : 'First requests would reserve'} ${usd(spent())} in total`)
