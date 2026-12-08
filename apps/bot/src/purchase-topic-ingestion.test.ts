import { describe, expect, test } from 'bun:test'

import { instantFromIso } from '@household/domain'
import { createTelegramBot } from './bot'

import {
  buildPurchaseAcknowledgement,
  handlePurchaseMessageResult,
  registerPurchaseTopicCallbacks,
  canConfirmActivePurchaseProposal,
  explicitPurchaseParticipantMemberIds,
  finalizePayerDecision,
  resolvePurchasePayer,
  resolveProposalParticipantSelection,
  resolveConfiguredPurchaseTopicRecord,
  type PurchaseTopicCandidate
} from './purchase-topic-ingestion'

const config = {
  householdId: '11111111-1111-4111-8111-111111111111',
  householdChatId: '-10012345',
  purchaseTopicId: 777
}

function candidate(overrides: Partial<PurchaseTopicCandidate> = {}): PurchaseTopicCandidate {
  return {
    updateId: 1,
    chatId: '-10012345',
    messageId: '10',
    threadId: '777',
    senderTelegramUserId: '10002',
    rawText: 'Bought toilet paper 30 gel',
    messageSentAt: instantFromIso('2026-03-05T00:00:00.000Z'),
    ...overrides
  }
}

function participants() {
  return [
    {
      id: 'participant-1',
      memberId: 'member-1',
      displayName: 'Mia',
      included: true
    },
    {
      id: 'participant-2',
      memberId: 'member-2',
      displayName: 'Dima',
      included: false
    }
  ] as const
}

function purchaseUpdate(
  text: string,
  options: {
    replyToBot?: boolean
    threadId?: number
    asCaption?: boolean
    asPhotoOnly?: boolean
  } = {}
) {
  const commandToken = text.split(' ')[0] ?? text

  return {
    update_id: 1001,
    message: {
      message_id: 55,
      date: Math.floor(Date.now() / 1000),
      message_thread_id: options.threadId ?? 777,
      is_topic_message: true,
      chat: {
        id: Number(config.householdChatId),
        type: 'supergroup'
      },
      from: {
        id: 10002,
        is_bot: false,
        first_name: 'Mia'
      },
      ...(options.replyToBot
        ? {
            reply_to_message: {
              message_id: 12,
              date: Math.floor(Date.now() / 1000),
              chat: {
                id: Number(config.householdChatId),
                type: 'supergroup'
              },
              from: {
                id: 999000,
                is_bot: true,
                first_name: 'Household Test Bot',
                username: 'household_test_bot'
              },
              text: 'Which amount was that purchase?'
            }
          }
        : {}),
      ...(options.asPhotoOnly
        ? {
            photo: [
              {
                file_id: 'photo-1',
                file_unique_id: 'photo-1',
                width: 100,
                height: 100
              }
            ]
          }
        : options.asCaption
          ? {
              caption: text,
              photo: [
                {
                  file_id: 'photo-1',
                  file_unique_id: 'photo-1',
                  width: 100,
                  height: 100
                }
              ]
            }
          : {
              text,
              entities: text.startsWith('/')
                ? [
                    {
                      offset: 0,
                      length: commandToken.length,
                      type: 'bot_command'
                    }
                  ]
                : []
            })
    }
  }
}

function callbackUpdate(data: string, fromId = 10002) {
  return {
    update_id: 1002,
    callback_query: {
      id: 'callback-1',
      from: {
        id: fromId,
        is_bot: false,
        first_name: 'Mia'
      },
      chat_instance: 'instance-1',
      data,
      message: {
        message_id: 77,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: Number(config.householdChatId),
          type: 'supergroup'
        },
        text: 'placeholder'
      }
    }
  }
}

function createTestBot() {
  const bot = createTelegramBot('000000:test-token')

  bot.botInfo = {
    id: 999000,
    is_bot: true,
    first_name: 'Household Test Bot',
    username: 'household_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: true,
    allows_users_to_create_topics: false
  }

  return bot
}

describe('resolveConfiguredPurchaseTopicRecord', () => {
  test('returns record when the configured topic role is purchase', () => {
    const record = resolveConfiguredPurchaseTopicRecord(candidate(), {
      householdId: 'household-1',
      role: 'purchase',
      telegramThreadId: '777',
      topicName: 'Общие покупки'
    })

    expect(record).not.toBeNull()
    expect(record?.householdId).toBe('household-1')
  })

  test('skips non-purchase topic bindings', () => {
    const record = resolveConfiguredPurchaseTopicRecord(candidate(), {
      householdId: 'household-1',
      role: 'feedback',
      telegramThreadId: '777',
      topicName: 'Feedback'
    })

    expect(record).toBeNull()
  })
})

describe('buildPurchaseAcknowledgement', () => {
  test('returns proposal acknowledgement for a likely purchase', () => {
    const result = buildPurchaseAcknowledgement({
      status: 'pending_confirmation',
      purchaseMessageId: 'proposal-1',
      parsedAmountMinor: 3000n,
      parsedCurrency: 'GEL',
      parsedItemDescription: 'toilet paper',
      amountSource: 'explicit',
      calculationExplanation: null,
      parserConfidence: 92,
      parserMode: 'llm',
      participants: participants()
    })

    // Participants are no longer listed in the text: the toggle buttons under the
    // proposal already show everyone.
    const [headline, split, ...rest] = result!.split('\n')
    expect(headline).toBe('🛒 <b>toilet paper · 30 ₾</b>')
    expect(split).toBe('For one person')
    expect(rest).toEqual([
      '',
      ...'Agreed on it? Split it evenly between those ticked. If not, everyone picks their own amount.\nWith no answer in a day, it splits evenly between those ticked.'.split(
        '\n'
      )
    ])
    expect(result).not.toContain('Dima')
  })

  test('shows a calculation note when the llm computed the total', () => {
    const result = buildPurchaseAcknowledgement({
      status: 'pending_confirmation',
      purchaseMessageId: 'proposal-1b',
      parsedAmountMinor: 3000n,
      parsedCurrency: 'GEL',
      parsedItemDescription: 'water bottles',
      amountSource: 'calculated',
      calculationExplanation: '5 x 6 lari = 30 lari',
      parserConfidence: 94,
      parserMode: 'llm',
      participants: participants()
    })

    const [headline, split, ...rest] = result!.split('\n')
    expect(headline).toBe('🛒 <b>water bottles · 30 ₾</b>')
    expect(split).toBe('For one person')
    expect(rest).toEqual([
      '',
      'Total worked out as 5 x 6 lari = 30 lari. Check it before saving.',
      '',
      ...'Agreed on it? Split it evenly between those ticked. If not, everyone picks their own amount.\nWith no answer in a day, it splits evenly between those ticked.'.split(
        '\n'
      )
    ])
  })

  test('returns explicit clarification text from the interpreter', () => {
    const result = buildPurchaseAcknowledgement({
      status: 'clarification_needed',
      purchaseMessageId: 'proposal-2',
      clarificationQuestion: 'Which currency was this purchase in?',
      parsedAmountMinor: 3000n,
      parsedCurrency: null,
      parsedItemDescription: 'toilet paper',
      amountSource: 'explicit',
      calculationExplanation: null,
      parserConfidence: 61,
      parserMode: 'llm'
    })

    expect(result).toBe('Which currency was this purchase in?')
  })

  test('returns fallback clarification when the interpreter question is missing', () => {
    const result = buildPurchaseAcknowledgement({
      status: 'clarification_needed',
      purchaseMessageId: 'proposal-3',
      clarificationQuestion: null,
      parsedAmountMinor: null,
      parsedCurrency: null,
      parsedItemDescription: 'toilet paper',
      amountSource: null,
      calculationExplanation: null,
      parserConfidence: 42,
      parserMode: 'llm'
    })

    expect(result).toBe('How much was it, and in which currency?')
  })

  test('returns parse failure acknowledgement without guessing values', () => {
    const result = buildPurchaseAcknowledgement({
      status: 'parse_failed',
      purchaseMessageId: 'proposal-4'
    })

    expect(result).toBe(
      'Could not read that as a purchase. Write what you bought, the amount and the currency.'
    )
  })

  test('does not acknowledge duplicates or non-purchase chatter', () => {
    expect(
      buildPurchaseAcknowledgement({
        status: 'duplicate'
      })
    ).toBeNull()

    expect(
      buildPurchaseAcknowledgement({
        status: 'ignored_not_purchase',
        purchaseMessageId: 'proposal-5'
      })
    ).toBeNull()
  })

  test('returns Russian proposal text when requested', () => {
    const result = buildPurchaseAcknowledgement(
      {
        status: 'pending_confirmation',
        purchaseMessageId: 'proposal-6',
        parsedAmountMinor: 3000n,
        parsedCurrency: 'GEL',
        parsedItemDescription: 'туалетная бумага',
        amountSource: 'explicit',
        calculationExplanation: null,
        parserConfidence: 92,
        parserMode: 'llm',
        participants: participants()
      },
      'ru'
    )

    const [headline, split, ...rest] = result!.split('\n')
    expect(headline).toBe('🛒 <b>туалетная бумага · 30 ₾</b>')
    expect(split).toBe('На одного')
    expect(rest).toEqual([
      '',
      ...'Если договорились — поровну между отмеченными. Если нет — каждый сам выбирает сумму.\nБез ответа через сутки сумма разделится поровну между отмеченными.'.split(
        '\n'
      )
    ])
  })
})

describe('resolveProposalParticipantSelection', () => {
  test('ignores explicit away participants when active members are available', () => {
    const participants = resolveProposalParticipantSelection({
      members: [
        {
          memberId: 'member-stas',
          telegramUserId: '10002',
          lifecycleStatus: 'active'
        },
        {
          memberId: 'member-dima',
          telegramUserId: '10003',
          lifecycleStatus: 'active'
        },
        {
          memberId: 'member-alice',
          telegramUserId: '10004',
          lifecycleStatus: 'away'
        }
      ],
      senderTelegramUserId: '10002',
      senderMemberId: 'member-stas',
      explicitParticipantMemberIds: ['member-stas', 'member-alice']
    })

    expect(participants).toEqual([
      {
        memberId: 'member-stas',
        included: true
      },
      {
        memberId: 'member-dima',
        included: false
      },
      {
        memberId: 'member-alice',
        included: false
      }
    ])
  })

  test('falls back to the sender when explicit members are no longer eligible', () => {
    const participants = resolveProposalParticipantSelection({
      members: [
        {
          memberId: 'member-stas',
          telegramUserId: '10002',
          lifecycleStatus: 'active'
        },
        {
          memberId: 'member-dima',
          telegramUserId: '10003',
          lifecycleStatus: 'active'
        },
        {
          memberId: 'member-alice',
          telegramUserId: '10004',
          lifecycleStatus: 'left'
        }
      ],
      senderTelegramUserId: '10002',
      senderMemberId: 'member-stas',
      explicitParticipantMemberIds: ['member-alice']
    })

    expect(participants).toEqual([
      {
        memberId: 'member-stas',
        included: true
      },
      {
        memberId: 'member-dima',
        included: false
      }
    ])
  })

  test('includes all active members by default and excludes away members', () => {
    const participants = resolveProposalParticipantSelection({
      members: [
        {
          memberId: 'member-ion',
          telegramUserId: '10002',
          lifecycleStatus: 'active'
        },
        {
          memberId: 'member-stas',
          telegramUserId: '10003',
          lifecycleStatus: 'active'
        },
        {
          memberId: 'member-alice',
          telegramUserId: '10004',
          lifecycleStatus: 'away'
        }
      ],
      senderTelegramUserId: '10002',
      senderMemberId: 'member-ion',
      explicitParticipantMemberIds: null
    })

    expect(participants).toEqual([
      {
        memberId: 'member-ion',
        included: true
      },
      {
        memberId: 'member-stas',
        included: true
      },
      {
        memberId: 'member-alice',
        included: false
      }
    ])
  })

  test('does not include away members when no active purchase participants exist', () => {
    const participants = resolveProposalParticipantSelection({
      members: [
        {
          memberId: 'member-away',
          telegramUserId: '10002',
          lifecycleStatus: 'away'
        },
        {
          memberId: 'member-other-away',
          telegramUserId: '10003',
          lifecycleStatus: 'away'
        }
      ],
      senderTelegramUserId: '10002',
      senderMemberId: 'member-away',
      explicitParticipantMemberIds: null
    })

    expect(participants).toEqual([
      {
        memberId: 'member-away',
        included: false
      },
      {
        memberId: 'member-other-away',
        included: false
      }
    ])
  })
})

describe('resolvePurchasePayer', () => {
  test('does not resolve an away sender as payer while active members are available', () => {
    const resolution = resolvePurchasePayer({
      rawText: 'купил хлеб 10 лари',
      senderMemberId: 'member-away',
      members: [
        {
          memberId: 'member-active',
          displayName: 'Mia',
          status: 'active'
        },
        {
          memberId: 'member-away',
          displayName: 'Dima',
          status: 'away'
        }
      ]
    })

    expect(resolution).toEqual({
      status: 'ambiguous',
      payerMemberId: null,
      payerCandidateMemberIds: ['member-active']
    })
  })

  test('does not resolve active sender when text names an away payer', () => {
    const resolution = resolvePurchasePayer({
      rawText: 'Dima bought bread 10 GEL',
      senderMemberId: 'member-active',
      members: [
        {
          memberId: 'member-active',
          displayName: 'Mia',
          status: 'active'
        },
        {
          memberId: 'member-away',
          displayName: 'Dima',
          status: 'away'
        }
      ]
    })

    expect(resolution).toEqual({
      status: 'ambiguous',
      payerMemberId: null,
      payerCandidateMemberIds: ['member-active']
    })
  })

  test('does not resolve an away payer when no active payer candidates exist', () => {
    const resolution = resolvePurchasePayer({
      rawText: 'купил хлеб 10 лари',
      senderMemberId: 'member-away',
      members: [
        {
          memberId: 'member-away',
          displayName: 'Dima',
          status: 'away'
        },
        {
          memberId: 'member-other-away',
          displayName: 'Mia',
          status: 'away'
        }
      ]
    })

    expect(resolution).toEqual({
      status: 'ambiguous',
      payerMemberId: null,
      payerCandidateMemberIds: []
    })
  })
})

describe('finalizePayerDecision', () => {
  test('turns interpreter-provided inactive payers into payer clarification', () => {
    const decision: Parameters<typeof finalizePayerDecision>[0]['decision'] = {
      status: 'pending_confirmation',
      parsedAmountMinor: 1000n,
      parsedCurrency: 'GEL',
      parsedItemDescription: 'bread',
      payerMemberId: 'member-away',
      payerCandidateMemberIds: null,
      amountSource: 'explicit',
      calculationExplanation: null,
      participantMemberIds: null,
      parserConfidence: 95,
      parserMode: 'llm',
      clarificationQuestion: null,
      parserError: null,
      needsReview: false
    }

    expect(
      finalizePayerDecision({
        decision,
        rawText: 'Dima bought bread 10 GEL',
        senderMemberId: 'member-active',
        householdMembers: [
          {
            memberId: 'member-active',
            displayName: 'Mia',
            status: 'active'
          },
          {
            memberId: 'member-away',
            displayName: 'Dima',
            status: 'away'
          }
        ]
      })
    ).toEqual({
      ...decision,
      status: 'clarification_needed',
      payerMemberId: null,
      payerCandidateMemberIds: ['member-active'],
      needsReview: true
    })
  })

  test('does not attach payer buttons before incomplete inactive-payer parses are complete', () => {
    const decision: Parameters<typeof finalizePayerDecision>[0]['decision'] = {
      status: 'clarification_needed',
      parsedAmountMinor: null,
      parsedCurrency: null,
      parsedItemDescription: 'bread',
      payerMemberId: 'member-away',
      payerCandidateMemberIds: null,
      amountSource: null,
      calculationExplanation: null,
      participantMemberIds: null,
      parserConfidence: 80,
      parserMode: 'llm',
      clarificationQuestion: 'How much did the bread cost?',
      parserError: null,
      needsReview: true
    }

    expect(
      finalizePayerDecision({
        decision,
        rawText: 'Dima bought bread',
        senderMemberId: 'member-active',
        householdMembers: [
          {
            memberId: 'member-active',
            displayName: 'Mia',
            status: 'active'
          },
          {
            memberId: 'member-away',
            displayName: 'Dima',
            status: 'away'
          }
        ]
      })
    ).toEqual({
      ...decision,
      payerMemberId: null,
      payerCandidateMemberIds: null,
      needsReview: true
    })
  })
})

describe('canConfirmActivePurchaseProposal', () => {
  const members = [
    {
      memberId: 'member-active',
      status: 'active' as const
    },
    {
      memberId: 'member-away',
      status: 'away' as const
    }
  ]

  test('allows confirmation only when payer and included participants are still active', () => {
    expect(
      canConfirmActivePurchaseProposal({
        payerMemberId: 'member-active',
        participants: [
          {
            memberId: 'member-active',
            included: true
          },
          {
            memberId: 'member-away',
            included: false
          }
        ],
        members
      })
    ).toBe(true)
  })

  test('rejects stale confirmation when payer or included participant is inactive', () => {
    expect(
      canConfirmActivePurchaseProposal({
        payerMemberId: 'member-away',
        participants: [
          {
            memberId: 'member-active',
            included: true
          }
        ],
        members
      })
    ).toBe(false)
    expect(
      canConfirmActivePurchaseProposal({
        payerMemberId: 'member-active',
        participants: [
          {
            memberId: 'member-away',
            included: true
          }
        ],
        members
      })
    ).toBe(false)
  })
})

describe('explicitPurchaseParticipantMemberIds', () => {
  test('ignores sender-only model participants when the text does not narrow the split', () => {
    expect(
      explicitPurchaseParticipantMemberIds({
        rawText: 'стиральный порошок уже купил 12 лари',
        participantMemberIds: ['member-ion']
      })
    ).toBeNull()
  })

  test('keeps participants when the text explicitly narrows the split', () => {
    expect(
      explicitPurchaseParticipantMemberIds({
        rawText: 'купил туалетку для меня и Димы 12 лари',
        participantMemberIds: ['member-ion', 'member-dima']
      })
    ).toEqual(['member-ion', 'member-dima'])
  })
})

describe('registerPurchaseTopicCallbacks', () => {
  function createHouseholdRepositoryForPurchases() {
    return {
      findHouseholdTopicByTelegramContext: async () => ({
        householdId: config.householdId,
        role: 'purchase' as const,
        telegramThreadId: '777',
        topicName: 'Покупки'
      }),
      getHouseholdChatByHouseholdId: async () => ({
        householdId: config.householdId,
        householdName: 'Test',
        telegramChatId: config.householdChatId,
        telegramChatType: 'supergroup',
        title: 'Test',
        defaultLocale: 'ru' as const
      })
    } as never
  }

  function createRepositoryFake() {
    const saved: Array<{ rawText: string; decision: string }> = []
    const confirmed: string[] = []

    const repository = {
      saved,
      confirmed,
      hasClarificationContext: async () => false,
      saveWithInterpretation: async (
        record: { rawText: string },
        interpretation: { decision: string; clarificationQuestion: string | null }
      ) => {
        saved.push({ rawText: record.rawText, decision: interpretation.decision })
        return {
          status: 'clarification_needed' as const,
          purchaseMessageId: 'pm-1',
          clarificationQuestion: interpretation.clarificationQuestion,
          parsedAmountMinor: null,
          parsedCurrency: null,
          parsedItemDescription: null,
          payerMemberId: null,
          payerDisplayName: null,
          amountSource: null,
          calculationExplanation: null,
          parserConfidence: null,
          parserMode: 'llm' as const
        }
      },
      confirm: async (purchaseMessageId: string) => {
        confirmed.push(purchaseMessageId)
        return {
          status: 'confirmed' as const,
          purchaseMessageId,
          householdId: config.householdId,
          participants: [],
          parsedAmountMinor: 3000n,
          parsedCurrency: 'GEL' as const,
          parsedItemDescription: 'toilet paper',
          payerMemberId: null,
          payerDisplayName: null,
          amountSource: 'explicit' as const,
          calculationExplanation: null,
          parserConfidence: 95,
          parserMode: 'llm' as const
        }
      },
      cancel: async () => ({ status: 'not_found' as const }),
      toggleParticipant: async () => ({ status: 'not_found' as const })
    }

    return repository
  }

  function captureCalls(bot: ReturnType<typeof createTestBot>) {
    const calls: Array<{ method: string; payload: unknown }> = []
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload })
      return {
        ok: true,
        result: {
          message_id: calls.length + 100,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(config.householdChatId), type: 'supergroup' },
          text: 'ok'
        }
      } as never
    })
    return calls
  }

  test('asks for details on photo-only purchase messages', async () => {
    const bot = createTestBot()
    const calls = captureCalls(bot)
    const repository = createRepositoryFake()

    registerPurchaseTopicCallbacks(
      bot,
      createHouseholdRepositoryForPurchases(),
      repository as never
    )

    await bot.handleUpdate(purchaseUpdate('', { asPhotoOnly: true }) as never)

    expect(repository.saved).toHaveLength(1)
    expect(repository.saved[0]?.rawText).toBe('[photo]')
    const reply = calls.find((call) => call.method === 'sendMessage')
    expect(reply).toBeDefined()
  })

  test('passes plain text messages through without saving', async () => {
    const bot = createTestBot()
    const calls = captureCalls(bot)
    const repository = createRepositoryFake()
    let reachedNext = false

    registerPurchaseTopicCallbacks(
      bot,
      createHouseholdRepositoryForPurchases(),
      repository as never
    )
    bot.on('message', async () => {
      reachedNext = true
    })

    await bot.handleUpdate(purchaseUpdate('купил хлеб 3 лари') as never)

    expect(repository.saved).toHaveLength(0)
    expect(reachedNext).toBe(true)
    expect(calls.find((call) => call.method === 'sendMessage')).toBeUndefined()
  })

  test('confirm callback flows through the repository', async () => {
    const bot = createTestBot()
    captureCalls(bot)
    const repository = createRepositoryFake()

    registerPurchaseTopicCallbacks(
      bot,
      createHouseholdRepositoryForPurchases(),
      repository as never
    )

    await bot.handleUpdate(callbackUpdate('purchase:confirm:pm-1') as never)

    expect(repository.confirmed).toEqual(['pm-1'])
  })

  function savedResult(status: 'confirmed' | 'already_confirmed') {
    return {
      status,
      purchaseMessageId: 'pm-1',
      householdId: config.householdId,
      participants: [],
      parsedAmountMinor: 1001n,
      parsedCurrency: 'GEL' as const,
      parsedItemDescription: 'shovel',
      payerMemberId: 'member-1',
      payerDisplayName: null,
      amountSource: null,
      calculationExplanation: null,
      parserConfidence: 95,
      parserMode: 'llm' as const
    }
  }

  function noticeServiceFake(mapped = true) {
    const replacedFor: string[] = []
    const syncedFor: string[] = []
    return {
      replacedFor,
      syncedFor,
      service: {
        replaceExistingPurchaseMessage: async (input: { purchaseId: string }) => {
          replacedFor.push(input.purchaseId)
          return true
        },
        syncPurchase: async (input: { purchaseId: string }) => {
          syncedFor.push(input.purchaseId)
          return mapped
        }
      }
    }
  }

  function answers(calls: Array<{ method: string; payload: unknown }>) {
    return calls
      .filter((call) => call.method === 'answerCallbackQuery')
      .map((call) => call.payload as { text?: string; show_alert?: boolean })
  }

  test('«По желанию» saves the proposal as a chip-in and redraws the card', async () => {
    const bot = createTestBot()
    const calls = captureCalls(bot)
    const chipIns: Array<{ id: string; actor: string; ask: unknown; period: string | null }> = []
    const repository = {
      ...createRepositoryFake(),
      confirmAsChipIn: async (
        id: string,
        actor: string,
        options: { ask: unknown; openPeriod: (householdId: string) => Promise<string | null> }
      ) => {
        chipIns.push({
          id,
          actor,
          ask: options.ask,
          period: await options.openPeriod(config.householdId)
        })
        return savedResult('confirmed')
      }
    }
    const notices = noticeServiceFake()

    registerPurchaseTopicCallbacks(
      bot,
      createHouseholdRepositoryForPurchases(),
      repository as never,
      {
        purchaseTopicNoticeService: notices.service as never,
        chipInOpenPeriod: async () => '2026-12'
      }
    )

    await bot.handleUpdate(callbackUpdate('purchase:chipin:pm-1') as never)

    expect(chipIns).toEqual([
      { id: 'pm-1', actor: '10002', ask: { kind: 'fraction', denominator: 3 }, period: '2026-12' }
    ])
    expect(repository.confirmed).toEqual([])
    expect(answers(calls)).toEqual([
      expect.objectContaining({ text: 'Готово: теперь каждый скидывается по желанию' })
    ])
    expect(notices.replacedFor).toEqual(['pm-1'])
    expect(notices.syncedFor).toEqual([])
    expect(calls.some((call) => call.method === 'editMessageText')).toBe(false)
  })

  test('only the payer can start a chip-in, and only into an open bill', async () => {
    for (const [status, text] of [
      ['payer_only', 'Предложить скинуться может только тот, кто платил'],
      [
        'closed',
        'Счёт для этой покупки сейчас не открыт, так что сбор не начать. Можно записать поровну.'
      ]
    ] as const) {
      const bot = createTestBot()
      const calls = captureCalls(bot)
      const repository = {
        ...createRepositoryFake(),
        confirmAsChipIn: async () => ({ status, householdId: config.householdId })
      }
      registerPurchaseTopicCallbacks(
        bot,
        createHouseholdRepositoryForPurchases(),
        repository as never,
        { chipInOpenPeriod: async () => '2026-12' }
      )

      await bot.handleUpdate(callbackUpdate('purchase:chipin:pm-1') as never)

      expect(answers(calls)).toEqual([expect.objectContaining({ text, show_alert: true })])
      expect(calls.some((call) => call.method === 'editMessageText')).toBe(false)
    }
  })

  test('a toggle or payer pick redrawn after a save or a cancel puts that card back', async () => {
    for (const [callback, status, mapped] of [
      ['purchase:participant:participant-1', 'confirmed', true],
      ['purchase:participant:participant-1', 'confirmed', false],
      ['purchase:participant:participant-1', 'cancelled', true],
      ['purchase:payer:pm-1:member-1', 'confirmed', true],
      ['purchase:payer:pm-1:member-1', 'confirmed', false],
      ['purchase:payer:pm-1:member-1', 'cancelled', true]
    ] as const) {
      const bot = createTestBot()
      const calls = captureCalls(bot)
      const repository = {
        ...createRepositoryFake(),
        toggleParticipant: async () => ({
          ...savedResult('confirmed'),
          status: 'updated' as const
        }),
        selectPayer: async () => ({
          ...savedResult('confirmed'),
          status: 'selected' as const
        }),
        proposalStatus: async () => status
      }
      const notices = noticeServiceFake(mapped)
      registerPurchaseTopicCallbacks(
        bot,
        createHouseholdRepositoryForPurchases(),
        repository as never,
        { purchaseTopicNoticeService: notices.service as never }
      )

      await bot.handleUpdate(callbackUpdate(callback) as never)

      const edits = calls
        .filter((call) => call.method === 'editMessageText')
        .map((call) => call.payload as { reply_markup?: { inline_keyboard: unknown[] } })
      if (status === 'confirmed') {
        expect(edits).toHaveLength(1)
        expect(notices.syncedFor).toEqual(['pm-1'])
        // No card anywhere yet: it was saved from this proposal, so it goes here.
        expect(notices.replacedFor).toEqual(mapped ? [] : ['pm-1'])
      } else {
        expect(notices.replacedFor).toEqual([])
        expect(edits).toHaveLength(2)
        expect(edits[1]?.reply_markup?.inline_keyboard).toEqual([])
        expect(notices.syncedFor).toEqual([])
      }
    }
  })

  test('picking the payer turns the question into a proposal that can confirm itself', async () => {
    const bot = createTestBot()
    captureCalls(bot)
    const picks: unknown[][] = []
    const repository = {
      ...createRepositoryFake(),
      selectPayer: async (...args: unknown[]) => {
        picks.push(args)
        return { ...savedResult('confirmed'), status: 'selected' as const }
      },
      proposalStatus: async () => 'pending_confirmation' as const
    }
    registerPurchaseTopicCallbacks(
      bot,
      createHouseholdRepositoryForPurchases(),
      repository as never
    )

    await bot.handleUpdate(callbackUpdate('purchase:payer:pm-1:member-1') as never)

    expect(picks).toEqual([
      [
        'pm-1',
        'member-1',
        expect.any(String),
        {
          telegramChatId: expect.any(String),
          telegramThreadId: expect.any(String),
          telegramMessageId: expect.any(String)
        }
      ]
    ])
  })

  test('a cancel that lost to a save keeps the saved card', async () => {
    const bot = createTestBot()
    const calls = captureCalls(bot)
    const repository = {
      ...createRepositoryFake(),
      cancel: async () => savedResult('already_confirmed')
    }
    const notices = noticeServiceFake()
    registerPurchaseTopicCallbacks(
      bot,
      createHouseholdRepositoryForPurchases(),
      repository as never,
      {
        purchaseTopicNoticeService: notices.service as never
      }
    )

    await bot.handleUpdate(callbackUpdate('purchase:cancel:pm-1') as never)

    expect(answers(calls).map((answer) => answer.text)).toEqual(['Уже записано'])
    expect(notices.replacedFor).toEqual([])
    expect(notices.syncedFor).toEqual(['pm-1'])
    expect(calls.some((call) => call.method === 'editMessageText')).toBe(false)
  })

  test('a saved chip-in is audited even when the tap cannot be answered', async () => {
    const bot = createTestBot()
    bot.api.config.use(async (prev, method, payload) => {
      if (method === 'answerCallbackQuery') throw new Error('query is too old')
      return prev(method, payload)
    })
    captureCalls(bot)
    const events: Array<{ eventType: string; metadata: { chipIn?: boolean } }> = []
    const repository = {
      ...createRepositoryFake(),
      confirmAsChipIn: async () => savedResult('confirmed')
    }
    const households = Object.assign(
      createHouseholdRepositoryForPurchases() as Record<string, unknown>,
      { getHouseholdMember: async () => ({ id: 'member-1', displayName: 'Стас' }) }
    )
    registerPurchaseTopicCallbacks(bot, households as never, repository as never, {
      purchaseTopicNoticeService: noticeServiceFake().service as never,
      auditNotificationService: {
        recordEvent: async (event: { eventType: string; metadata: { chipIn?: boolean } }) => {
          events.push(event)
        }
      } as never,
      chipInOpenPeriod: async () => '2026-12'
    })

    await bot.handleUpdate(callbackUpdate('purchase:chipin:pm-1') as never)

    expect(events).toEqual([
      expect.objectContaining({
        eventType: 'purchase.confirmed',
        metadata: expect.objectContaining({ chipIn: true })
      })
    ])
  })

  test('a late tap redraws only the purchase card it already has', async () => {
    const bot = createTestBot()
    const calls = captureCalls(bot)
    const repository = {
      ...createRepositoryFake(),
      confirm: async () => savedResult('already_confirmed'),
      confirmAsChipIn: async () => savedResult('already_confirmed')
    }
    const notices = noticeServiceFake()
    registerPurchaseTopicCallbacks(
      bot,
      createHouseholdRepositoryForPurchases(),
      repository as never,
      { purchaseTopicNoticeService: notices.service as never, chipInOpenPeriod: async () => null }
    )

    await bot.handleUpdate(callbackUpdate('purchase:confirm:pm-1') as never)
    await bot.handleUpdate(callbackUpdate('purchase:chipin:pm-1') as never)

    expect(answers(calls).map((answer) => answer.text)).toEqual(['Уже записано', 'Уже записано'])
    expect(notices.replacedFor).toEqual([])
    expect(notices.syncedFor).toEqual(['pm-1', 'pm-1'])
    expect(calls.some((call) => call.method === 'editMessageText')).toBe(false)
  })
})

describe('handlePurchaseMessageResult', () => {
  const record = { ...candidate(), householdId: config.householdId }

  function fakeContext() {
    const replies: string[] = []
    const keyboards: unknown[] = []
    const ctx = {
      msg: { message_id: 10 },
      me: { id: 1 },
      async reply(text: string, options?: { reply_markup?: { inline_keyboard: unknown } }) {
        replies.push(text)
        keyboards.push(options?.reply_markup?.inline_keyboard)
        return { message_id: 777, date: 1_700_000_000 }
      }
    }
    return { ctx: ctx as never, replies, keyboards }
  }

  test('the proposal asks how to split: evenly or by choice', async () => {
    const { ctx, keyboards } = fakeContext()

    await handlePurchaseMessageResult(ctx, record, proposal, 'ru', undefined)

    const rows = keyboards[0] as Array<Array<{ text: string; callback_data: string }>>
    expect(rows.slice(-2)).toEqual([
      [
        { text: '⚖️ Поровну', callback_data: 'purchase:confirm:pm-1' },
        { text: '🤝 По желанию', callback_data: 'purchase:chipin:pm-1' }
      ],
      [{ text: 'Отмена', callback_data: 'purchase:cancel:pm-1' }]
    ])
  })

  const proposal = {
    status: 'pending_confirmation' as const,
    purchaseMessageId: 'pm-1',
    parsedAmountMinor: 1700n,
    parsedCurrency: 'GEL' as const,
    parsedItemDescription: 'washing powder',
    payerMemberId: 'member-1',
    payerDisplayName: 'Стас',
    amountSource: null,
    calculationExplanation: null,
    parserConfidence: 90,
    parserMode: 'llm' as const,
    participants: [
      {
        id: 'p1',
        memberId: 'member-1',
        displayName: 'Стас',
        included: true,
        memberStatus: 'active' as const
      }
    ]
  }

  test('remembers the proposal message so it can be auto-confirmed later', async () => {
    const { ctx, replies } = fakeContext()
    const recorded: unknown[] = []

    await handlePurchaseMessageResult(ctx, record, proposal, 'ru', undefined, undefined, {
      async recordProposalMessage(purchaseMessageId, message) {
        recorded.push({ purchaseMessageId, ...message })
      }
    })

    expect(replies).toHaveLength(1)
    expect(replies[0]).toContain('Без ответа через сутки сумма разделится поровну')
    expect(recorded).toEqual([
      {
        purchaseMessageId: 'pm-1',
        householdId: config.householdId,
        telegramChatId: '-10012345',
        telegramThreadId: '777',
        telegramMessageId: '777'
      }
    ])
  })

  test('does not record a message for questions that are not proposals', async () => {
    const { ctx } = fakeContext()
    const recorded: unknown[] = []

    await handlePurchaseMessageResult(
      ctx,
      record,
      {
        status: 'clarification_needed',
        purchaseMessageId: 'pm-2',
        clarificationQuestion: 'Сколько?',
        parsedAmountMinor: null,
        parsedCurrency: null,
        parsedItemDescription: null,
        parserConfidence: 40,
        parserMode: 'llm'
      },
      'ru',
      undefined,
      undefined,
      {
        async recordProposalMessage(purchaseMessageId) {
          recorded.push(purchaseMessageId)
        }
      }
    )

    expect(recorded).toEqual([])
  })

  test('a failure to record does not break the reply', async () => {
    const { ctx, replies } = fakeContext()

    await handlePurchaseMessageResult(ctx, record, proposal, 'en', undefined, undefined, {
      async recordProposalMessage() {
        throw new Error('db down')
      }
    })

    expect(replies).toHaveLength(1)
  })
})
