import { describe, expect, test } from 'bun:test'

import { Temporal, type AiBudgetState } from '@household/domain'
import type {
  AiBudgetRepository,
  HouseholdAuditNotificationRepository,
  HouseholdConfigurationRepository,
  HouseholdNotificationSettingsRecord
} from '@household/ports'

import { createMiniAppAdminService } from './miniapp-admin-service'

function repository(): HouseholdConfigurationRepository {
  let memberPresenceDays: {
    householdId: string
    memberId: string
    period: string
    daysPresent: number
  }[] = []

  return {
    registerTelegramHouseholdChat: async () => ({
      status: 'existing',
      household: {
        householdId: 'household-1',
        householdName: 'Kojori House',
        telegramChatId: '-100123',
        telegramChatType: 'supergroup',
        title: 'Kojori House',
        defaultLocale: 'ru'
      }
    }),
    getTelegramHouseholdChat: async () => null,
    getHouseholdChatByHouseholdId: async () => ({
      householdId: 'household-1',
      householdName: 'Kojori House',
      telegramChatId: '-100123',
      telegramChatType: 'supergroup',
      title: 'Kojori House',
      defaultLocale: 'ru'
    }),
    bindHouseholdTopic: async (input) => ({
      householdId: input.householdId,
      role: input.role,
      telegramThreadId: input.telegramThreadId,
      topicName: input.topicName?.trim() || null
    }),
    getHouseholdTopicBinding: async () => null,
    findHouseholdTopicByTelegramContext: async () => null,
    listPendingTopicRenames: async () => [],
    settleTopicRename: async () => {},
    listHouseholdTopicBindings: async () => [
      {
        householdId: 'household-1',
        role: 'purchase',
        telegramThreadId: '2',
        topicName: 'Общие покупки'
      }
    ],
    clearHouseholdTopicBindings: async () => {},
    listHouseholdTargets: async () => [],
    upsertHouseholdJoinToken: async () => ({
      householdId: 'household-1',
      householdName: 'Kojori House',
      token: 'join-token',
      createdByTelegramUserId: null
    }),
    getHouseholdJoinToken: async () => null,
    getHouseholdByJoinToken: async () => null,
    upsertPendingHouseholdMember: async (input) => ({
      householdId: input.householdId,
      householdName: 'Kojori House',
      telegramUserId: input.telegramUserId,
      displayName: input.displayName,
      username: input.username?.trim() || null,
      languageCode: input.languageCode?.trim() || null,
      householdDefaultLocale: 'ru'
    }),
    getPendingHouseholdMember: async () => null,
    findPendingHouseholdMemberByTelegramUserId: async () => null,
    ensureHouseholdMember: async (input) => ({
      id: `member-${input.telegramUserId}`,
      householdId: input.householdId,
      telegramUserId: input.telegramUserId,
      displayName: input.displayName,
      status: input.status ?? 'active',
      preferredLocale: input.preferredLocale ?? null,
      householdDefaultLocale: 'ru',
      rentShareWeight: 1,
      isAdmin: input.isAdmin === true
    }),
    getHouseholdMember: async () => null,
    listHouseholdMembers: async () => [
      {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    ],
    listHouseholdMembersByTelegramUserId: async () => [],
    listPendingHouseholdMembers: async () => [
      {
        householdId: 'household-1',
        householdName: 'Kojori House',
        telegramUserId: '123456',
        displayName: 'Stan',
        username: 'stan',
        languageCode: 'ru',
        householdDefaultLocale: 'ru'
      }
    ],
    approvePendingHouseholdMember: async (input) =>
      input.telegramUserId === '123456'
        ? {
            id: 'member-123456',
            householdId: input.householdId,
            telegramUserId: input.telegramUserId,
            displayName: 'Stan',
            status: 'active',
            preferredLocale: null,
            householdDefaultLocale: 'ru',
            rentShareWeight: 1,
            isAdmin: false
          }
        : null,
    rejectPendingHouseholdMember: async (input) => input.telegramUserId === '123456',
    updateHouseholdDefaultLocale: async (_householdId, locale) => ({
      householdId: 'household-1',
      householdName: 'Kojori House',
      telegramChatId: '-100123',
      telegramChatType: 'supergroup',
      title: 'Kojori House',
      defaultLocale: locale
    }),
    updateMemberPreferredLocale: async (_householdId, telegramUserId, locale) =>
      telegramUserId === '123456'
        ? {
            id: 'member-123456',
            householdId: 'household-1',
            telegramUserId,
            displayName: 'Stan',
            status: 'active',
            preferredLocale: locale,
            householdDefaultLocale: 'ru',
            rentShareWeight: 1,
            isAdmin: false
          }
        : null,
    updateHouseholdMemberDisplayName: async (_householdId, memberId, displayName) =>
      memberId === 'member-123456'
        ? {
            id: memberId,
            householdId: 'household-1',
            telegramUserId: '123456',
            displayName,
            status: 'active',
            preferredLocale: null,
            householdDefaultLocale: 'ru',
            rentShareWeight: 1,
            isAdmin: false
          }
        : null,
    getHouseholdBillingSettings: async (householdId) => ({
      householdId,
      settlementCurrency: 'GEL',
      rentAmountMinor: null,
      rentCurrency: 'USD',
      rentDueDay: 20,
      rentWarningDay: 17,
      utilitiesDueDay: 4,
      utilitiesReminderDay: 3,
      preferredUtilityPayerMemberId: null,
      timezone: 'Asia/Tbilisi',
      rentPaymentDestinations: null
    }),
    updateHouseholdBillingSettings: async (input) => ({
      householdId: input.householdId,
      settlementCurrency: 'GEL',
      rentAmountMinor: input.rentAmountMinor ?? null,
      rentCurrency: input.rentCurrency ?? 'USD',
      rentDueDay: input.rentDueDay ?? 20,
      rentWarningDay: input.rentWarningDay ?? 17,
      utilitiesDueDay: input.utilitiesDueDay ?? 4,
      utilitiesReminderDay: input.utilitiesReminderDay ?? 3,
      preferredUtilityPayerMemberId: input.preferredUtilityPayerMemberId ?? null,
      timezone: input.timezone ?? 'Asia/Tbilisi',
      rentPaymentDestinations: input.rentPaymentDestinations ?? null
    }),
    getHouseholdAssistantConfig: async (householdId) => ({
      householdId,
      assistantContext: 'House in Kojori',
      assistantTone: 'Playful'
    }),
    updateHouseholdAssistantConfig: async (input) => ({
      householdId: input.householdId,
      assistantContext: input.assistantContext ?? 'House in Kojori',
      assistantTone: input.assistantTone ?? 'Playful'
    }),
    listHouseholdUtilityCategories: async () => [],
    upsertHouseholdUtilityCategory: async (input) => ({
      id: input.slug ?? 'utility-category-1',
      householdId: input.householdId,
      slug: input.slug ?? 'custom',
      name: input.name,
      sortOrder: input.sortOrder,
      isActive: input.isActive
    }),
    promoteHouseholdAdmin: async (householdId, memberId) =>
      memberId === 'member-123456'
        ? {
            id: memberId,
            householdId,
            telegramUserId: '123456',
            displayName: 'Stan',
            status: 'active',
            preferredLocale: null,
            householdDefaultLocale: 'ru',
            rentShareWeight: 1,
            isAdmin: true
          }
        : null,
    demoteHouseholdAdmin: async (householdId, memberId) =>
      memberId === 'member-123456'
        ? {
            id: memberId,
            householdId,
            telegramUserId: '123456',
            displayName: 'Stan',
            status: 'active',
            preferredLocale: null,
            householdDefaultLocale: 'ru',
            rentShareWeight: 1,
            isAdmin: false
          }
        : null,
    updateHouseholdMemberRentShareWeight: async (_householdId, memberId, rentShareWeight) =>
      memberId === 'member-123456'
        ? {
            id: memberId,
            householdId: 'household-1',
            telegramUserId: '123456',
            displayName: 'Stan',
            status: 'active',
            preferredLocale: null,
            householdDefaultLocale: 'ru',
            rentShareWeight,
            isAdmin: false
          }
        : null,
    updateHouseholdMemberStatus: async (_householdId, memberId, status) =>
      memberId === 'member-123456'
        ? {
            id: memberId,
            householdId: 'household-1',
            telegramUserId: '123456',
            displayName: 'Stan',
            status,
            preferredLocale: null,
            householdDefaultLocale: 'ru',
            rentShareWeight: 1,
            isAdmin: false
          }
        : null,
    upsertHouseholdMemberPresenceDays: async (input) => {
      const next = {
        householdId: input.householdId,
        memberId: input.memberId,
        period: input.period,
        daysPresent: input.daysPresent
      }
      memberPresenceDays = [
        ...memberPresenceDays.filter(
          (entry) =>
            !(
              entry.householdId === input.householdId &&
              entry.memberId === input.memberId &&
              entry.period === input.period
            )
        ),
        next
      ]
      return next
    },
    deleteHouseholdMemberPresenceDays: async (householdId, memberId, period) => {
      const before = memberPresenceDays.length
      memberPresenceDays = memberPresenceDays.filter(
        (entry) =>
          !(
            entry.householdId === householdId &&
            entry.memberId === memberId &&
            entry.period === period
          )
      )
      return memberPresenceDays.length !== before
    }
  }
}

function auditNotificationRepository(): HouseholdAuditNotificationRepository & {
  settings: HouseholdNotificationSettingsRecord
} {
  const now = Temporal.Instant.from('2026-03-24T00:00:00Z')
  let settings: HouseholdNotificationSettingsRecord = {
    householdId: 'household-1',
    periodEvents: true,
    planEvents: true,
    purchaseEvents: true,
    paymentEvents: true,
    createdAt: now,
    updatedAt: now
  }
  const repository = {
    get settings() {
      return settings
    },
    set settings(value) {
      settings = value
    },
    createAuditEvent: async () => {
      throw new Error('not used')
    },
    getAuditEventById: async () => null,
    getNotificationSettings: async () => settings,
    updateNotificationSettings: async (input) => {
      settings = {
        ...settings,
        ...input
      }
      return settings
    },
    updateAuditEventDelivery: async () => {
      throw new Error('not used')
    },
    listAuditEventsForHousehold: async () => []
  } satisfies HouseholdAuditNotificationRepository & {
    settings: HouseholdNotificationSettingsRecord
  }
  return repository
}

describe('createMiniAppAdminService', () => {
  test('returns billing settings, topic bindings, utility categories, and members for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.getSettings({
      householdId: 'household-1',
      actorIsAdmin: true
    })

    expect(result).toEqual({
      status: 'ok',
      householdName: 'Kojori House',
      settings: {
        householdId: 'household-1',
        settlementCurrency: 'GEL',
        rentAmountMinor: null,
        rentCurrency: 'USD',
        rentDueDay: 20,
        rentWarningDay: 17,
        utilitiesDueDay: 4,
        utilitiesReminderDay: 3,
        preferredUtilityPayerMemberId: null,
        timezone: 'Asia/Tbilisi',
        rentPaymentDestinations: null
      },
      assistantConfig: {
        householdId: 'household-1',
        assistantContext: 'House in Kojori',
        assistantTone: 'Playful'
      },
      notificationSettings: expect.objectContaining({
        householdId: 'household-1',
        periodEvents: true,
        planEvents: true,
        purchaseEvents: true,
        paymentEvents: true
      }),
      topics: [
        {
          householdId: 'household-1',
          role: 'purchase',
          telegramThreadId: '2',
          topicName: 'Общие покупки'
        }
      ],
      categories: [],
      facts: [],
      members: [
        {
          id: 'member-123456',
          householdId: 'household-1',
          telegramUserId: '123456',
          displayName: 'Stan',
          status: 'active',
          preferredLocale: null,
          householdDefaultLocale: 'ru',
          rentShareWeight: 1,
          isAdmin: false
        }
      ],
      aiBudget: null
    })
  })

  function aiBudget() {
    const saved: unknown[] = []
    const state: AiBudgetState = {
      mainModel: 'gpt-6.1-terra',
      monthlyLimitMicroUsd: 1_000_000n,
      revision: 0,
      monthSpentMicroUsd: 420_000n,
      daySpentMicroUsd: 0n
    }
    const repository = {
      getState: async () => state,
      updateSettings: async (input: unknown) => void saved.push(input)
    } as unknown as AiBudgetRepository
    return { repository, saved, state }
  }

  const billing = {
    householdId: 'household-1',
    rentDueDay: 20,
    rentWarningDay: 17,
    utilitiesDueDay: 4,
    utilitiesReminderDay: 3,
    timezone: 'Asia/Tbilisi'
  }

  test('shows and saves the AI model and limit for admins', async () => {
    const ai = aiBudget()
    const service = createMiniAppAdminService(
      repository(),
      undefined,
      undefined,
      undefined,
      ai.repository
    )

    expect(
      await service.getSettings({ householdId: 'household-1', actorIsAdmin: true })
    ).toMatchObject({ aiBudget: ai.state })
    const result = await service.updateSettings({
      ...billing,
      actorIsAdmin: true,
      aiMainModel: 'gpt-6.2-sol',
      aiMonthlyLimitUsd: '2.50'
    })
    expect(result.status).toBe('ok')
    await service.updateSettings({ ...billing, actorIsAdmin: true })
    expect(ai.saved).toEqual([{ mainModel: 'gpt-6.2-sol', monthlyLimitMicroUsd: 2_500_000n }])
  })

  test('saves nothing for a non-admin, an unknown model or a limit out of bounds', async () => {
    const ai = aiBudget()
    const stored = repository()
    let billingWrites = 0
    const updateBilling = stored.updateHouseholdBillingSettings
    stored.updateHouseholdBillingSettings = (input) => {
      billingWrites += 1
      return updateBilling(input)
    }
    const service = createMiniAppAdminService(
      stored,
      undefined,
      undefined,
      undefined,
      ai.repository
    )
    const save = (input: { aiMainModel?: string; aiMonthlyLimitUsd?: string }, admin = true) =>
      service.updateSettings({ ...billing, actorIsAdmin: admin, ...input })

    expect(await save({ aiMonthlyLimitUsd: '2' }, false)).toEqual({
      status: 'rejected',
      reason: 'not_admin'
    })
    for (const input of [
      { aiMainModel: 'gpt-6.3-astra' },
      { aiMonthlyLimitUsd: '0.49' },
      { aiMonthlyLimitUsd: '5.01' },
      { aiMainModel: 'gpt-6-luna', aiMonthlyLimitUsd: 'much' }
    ]) {
      expect(await save(input)).toEqual({ status: 'rejected', reason: 'invalid_settings' })
    }
    expect([ai.saved, billingWrites]).toEqual([[], 0])
  })

  test('a partial update touches only what it names, checked against what is stored', async () => {
    const stored = repository()
    const writes: unknown[] = []
    const updateBilling = stored.updateHouseholdBillingSettings
    stored.updateHouseholdBillingSettings = (input) => {
      writes.push(input)
      return updateBilling(input)
    }
    const service = createMiniAppAdminService(stored)
    const save = async (input: Partial<Parameters<typeof service.updateSettings>[0]>) =>
      (await service.updateSettings({ householdId: 'household-1', actorIsAdmin: true, ...input }))
        .status

    expect(await save({ assistantTone: 'Теплее' })).toBe('ok')
    expect(writes).toEqual([{ householdId: 'household-1' }])

    const { rentDueDay } = await stored.getHouseholdBillingSettings('household-1')
    expect(await save({ rentWarningDay: rentDueDay })).toBe('ok')
    expect(writes.at(-1)).toEqual({ householdId: 'household-1', rentWarningDay: rentDueDay })
    // Fine on its own, but later than the stored due date.
    expect(await save({ rentWarningDay: rentDueDay + 1 })).toBe('rejected')
    expect(await save({ timezone: 'Moon/Base' })).toBe('rejected')
    expect(writes).toHaveLength(2)
  })

  test('updates billing settings for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.updateSettings({
      householdId: 'household-1',
      actorIsAdmin: true,
      rentAmountMajor: '700',
      rentCurrency: 'USD',
      rentDueDay: 21,
      rentWarningDay: 18,
      utilitiesDueDay: 5,
      utilitiesReminderDay: 4,
      preferredUtilityPayerMemberId: 'member-123456',
      timezone: 'Asia/Tbilisi'
    })

    expect(result).toEqual({
      status: 'ok',
      householdName: 'Kojori House',
      settings: {
        householdId: 'household-1',
        settlementCurrency: 'GEL',
        rentAmountMinor: 70000n,
        rentCurrency: 'USD',
        rentDueDay: 21,
        rentWarningDay: 18,
        utilitiesDueDay: 5,
        utilitiesReminderDay: 4,
        preferredUtilityPayerMemberId: 'member-123456',
        timezone: 'Asia/Tbilisi',
        rentPaymentDestinations: null
      },
      assistantConfig: {
        householdId: 'household-1',
        assistantContext: 'House in Kojori',
        assistantTone: 'Playful'
      },
      notificationSettings: expect.objectContaining({
        householdId: 'household-1',
        periodEvents: true,
        planEvents: true,
        purchaseEvents: true,
        paymentEvents: true
      })
    })
  })

  test('keeps purchase review off while no bill carries the purchase balance', async () => {
    const updates: (boolean | undefined)[] = []
    const repo = repository()
    const service = createMiniAppAdminService({
      ...repo,
      updateHouseholdBillingSettings: async (input) => {
        updates.push(input.purchaseReviewEnabled)
        return repo.updateHouseholdBillingSettings(input)
      }
    })
    const save = (input: {
      purchaseReviewEnabled?: boolean
      paymentBalanceAdjustmentPolicy?: string
    }) =>
      service.updateSettings({
        householdId: 'household-1',
        actorIsAdmin: true,
        rentDueDay: 21,
        rentWarningDay: 18,
        utilitiesDueDay: 5,
        utilitiesReminderDay: 4,
        timezone: 'Asia/Tbilisi',
        ...input
      })
    await save({ purchaseReviewEnabled: true, paymentBalanceAdjustmentPolicy: 'utilities' })
    await save({ purchaseReviewEnabled: true, paymentBalanceAdjustmentPolicy: 'separate' })
    await save({ paymentBalanceAdjustmentPolicy: 'separate' })
    await save({})
    expect(updates).toEqual([true, false, false, undefined])
  })

  test('accepts multiline custom assistant instructions', async () => {
    const service = createMiniAppAdminService(repository())
    const assistantTone = [
      'Пиши как в дружеском чате, иногда используй скобочки)',
      'Кота называй финансовым директором.'
    ].join('\n')

    const result = await service.updateSettings({
      householdId: 'household-1',
      actorIsAdmin: true,
      rentDueDay: 20,
      rentWarningDay: 17,
      utilitiesDueDay: 4,
      utilitiesReminderDay: 3,
      timezone: 'Asia/Tbilisi',
      assistantTone
    })

    expect(result.status).toBe('ok')
    if (result.status === 'ok') {
      expect(result.assistantConfig.assistantTone).toBe(assistantTone)
    }
  })

  test('updates notification category settings for admins', async () => {
    const auditRepository = auditNotificationRepository()
    const service = createMiniAppAdminService(repository(), undefined, undefined, auditRepository)

    const result = await service.updateSettings({
      householdId: 'household-1',
      actorIsAdmin: true,
      rentDueDay: 21,
      rentWarningDay: 18,
      utilitiesDueDay: 5,
      utilitiesReminderDay: 4,
      timezone: 'Asia/Tbilisi',
      notificationSettings: {
        purchaseEvents: false,
        paymentEvents: false
      }
    })

    expect(result).toMatchObject({
      status: 'ok',
      notificationSettings: {
        householdId: 'household-1',
        periodEvents: true,
        planEvents: true,
        purchaseEvents: false,
        paymentEvents: false
      }
    })
    expect(auditRepository.settings.purchaseEvents).toBe(false)
    expect(auditRepository.settings.paymentEvents).toBe(false)
  })

  test('rejects invalid timezones when updating billing settings', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.updateSettings({
      householdId: 'household-1',
      actorIsAdmin: true,
      rentDueDay: 21,
      rentWarningDay: 18,
      utilitiesDueDay: 5,
      utilitiesReminderDay: 4,
      preferredUtilityPayerMemberId: null,
      timezone: 'Moon/Base'
    })

    expect(result).toEqual({
      status: 'rejected',
      reason: 'invalid_settings'
    })
  })

  test('stores presence days override for admins', async () => {
    const service = createMiniAppAdminService(repository())
    const result = await service.updateMemberPresenceDays({
      householdId: 'household-1',
      actorIsAdmin: true,
      memberId: 'member-123456',
      period: '2026-03',
      daysPresent: 7
    })

    expect(result).toEqual({
      status: 'ok',
      presenceDays: {
        householdId: 'household-1',
        memberId: 'member-123456',
        period: '2026-03',
        daysPresent: 7
      }
    })
  })

  test('upserts utility categories for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.upsertUtilityCategory({
      householdId: 'household-1',
      actorIsAdmin: true,
      name: 'Internet',
      sortOrder: 0,
      isActive: true
    })

    expect(result).toEqual({
      status: 'ok',
      category: {
        id: 'utility-category-1',
        householdId: 'household-1',
        slug: 'custom',
        name: 'Internet',
        sortOrder: 0,
        isActive: true
      }
    })
  })

  test('lists pending members for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.listPendingMembers({
      householdId: 'household-1',
      actorIsAdmin: true
    })

    expect(result).toEqual({
      status: 'ok',
      members: [
        {
          householdId: 'household-1',
          householdName: 'Kojori House',
          telegramUserId: '123456',
          displayName: 'Stan',
          username: 'stan',
          languageCode: 'ru',
          householdDefaultLocale: 'ru'
        }
      ]
    })
  })

  test('rejects pending member listing for non-admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.listPendingMembers({
      householdId: 'household-1',
      actorIsAdmin: false
    })

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_admin'
    })
  })

  test('approves a pending member for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.approvePendingMember({
      householdId: 'household-1',
      actorIsAdmin: true,
      pendingTelegramUserId: '123456'
    })

    expect(result).toEqual({
      status: 'approved',
      member: {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    })
  })

  test('promotes an active member to household admin', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.promoteMemberToAdmin({
      householdId: 'household-1',
      actorIsAdmin: true,
      memberId: 'member-123456'
    })

    expect(result).toEqual({
      status: 'ok',
      member: {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      }
    })
  })

  test('demotes a household admin when another admin still exists', async () => {
    const service = createMiniAppAdminService({
      ...repository(),
      listHouseholdMembers: async () => [
        {
          id: 'member-123456',
          householdId: 'household-1',
          telegramUserId: '123456',
          displayName: 'Stan',
          status: 'active',
          preferredLocale: null,
          householdDefaultLocale: 'ru',
          rentShareWeight: 1,
          isAdmin: true
        },
        {
          id: 'member-999999',
          householdId: 'household-1',
          telegramUserId: '999999',
          displayName: 'Mia',
          status: 'active',
          preferredLocale: null,
          householdDefaultLocale: 'ru',
          rentShareWeight: 1,
          isAdmin: true
        }
      ]
    })

    const result = await service.demoteMemberFromAdmin({
      householdId: 'household-1',
      actorIsAdmin: true,
      memberId: 'member-123456'
    })

    expect(result).toEqual({
      status: 'ok',
      member: {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    })
  })

  test('rejects demoting the last household admin', async () => {
    const service = createMiniAppAdminService({
      ...repository(),
      listHouseholdMembers: async () => [
        {
          id: 'member-123456',
          householdId: 'household-1',
          telegramUserId: '123456',
          displayName: 'Stan',
          status: 'active',
          preferredLocale: null,
          householdDefaultLocale: 'ru',
          rentShareWeight: 1,
          isAdmin: true
        }
      ]
    })

    const result = await service.demoteMemberFromAdmin({
      householdId: 'household-1',
      actorIsAdmin: true,
      memberId: 'member-123456'
    })

    expect(result).toEqual({
      status: 'rejected',
      reason: 'last_admin'
    })
  })

  test('updates the acting member display name', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.updateOwnDisplayName({
      householdId: 'household-1',
      actorMemberId: 'member-123456',
      displayName: 'Stan Cozy'
    })

    expect(result).toEqual({
      status: 'ok',
      member: {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan Cozy',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    })
  })

  test('updates another member display name for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.updateMemberDisplayName({
      householdId: 'household-1',
      actorIsAdmin: true,
      memberId: 'member-123456',
      displayName: 'Stan Cozy'
    })

    expect(result).toEqual({
      status: 'ok',
      member: {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan Cozy',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    })
  })

  test('updates a household member lifecycle status for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.updateMemberStatus({
      householdId: 'household-1',
      actorIsAdmin: true,
      memberId: 'member-123456',
      status: 'away'
    })

    expect(result).toEqual({
      status: 'ok',
      member: {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'away',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    })
  })

  test('stores period-scoped member presence days for admins', async () => {
    const service = createMiniAppAdminService(repository())

    const result = await service.updateMemberPresenceDays({
      householdId: 'household-1',
      actorIsAdmin: true,
      memberId: 'member-123456',
      period: '2026-03',
      daysPresent: 7
    })

    expect(result).toEqual({
      status: 'ok',
      presenceDays: {
        householdId: 'household-1',
        memberId: 'member-123456',
        period: '2026-03',
        daysPresent: 7
      }
    })
  })
})
