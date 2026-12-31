import type { YearWrappedCharge, YearWrappedFacts, YearWrappedMoney } from '@household/ports'

export const gel = (major: number): YearWrappedMoney => ({
  amountMinor: BigInt(major) * 100n,
  currency: 'GEL'
})
export const usd = (major: number): YearWrappedMoney => ({
  amountMinor: BigInt(major) * 100n,
  currency: 'USD'
})
export const charge = (
  entered: YearWrappedMoney,
  settled: YearWrappedMoney | null = entered
): YearWrappedCharge => ({ entered, settled })

export const emptyFacts: YearWrappedFacts = {
  members: [],
  months: [],
  purchases: [],
  choresDone: [],
  messages: [],
  anonymousMessages: 0,
  quotes: []
}

export const purchase = (
  description: string | null,
  by: string,
  input: { period?: string; hour?: number; amount?: YearWrappedCharge; recordedBy?: string } = {}
): YearWrappedFacts['purchases'][number] => ({
  ...(input.amount ?? charge(gel(20))),
  period: input.period ?? '2026-05',
  payerMemberId: by,
  recordedByMemberId: input.recordedBy ?? by,
  recordedHour: input.hour ?? 14,
  description
})

export const message = (
  from: string | 'bot',
  minute: number,
  input: { names?: boolean; thread?: string; job?: boolean; period?: string } = {}
): YearWrappedFacts['messages'][number] => ({
  threadId: input.thread ?? null,
  jobTopic: input.job ?? false,
  isBot: from === 'bot',
  memberId: from === 'bot' ? null : from,
  namesBot: input.names ?? false,
  period: input.period ?? '2026-05',
  sentAtEpochSeconds: 1_780_000_000 + minute * 60
})

/** A made-up house that moved in in March, with every card filled. */
export function sampleFacts(): YearWrappedFacts {
  const months = Array.from({ length: 10 }, (_, index) => ({
    period: `2026-${String(index + 3).padStart(2, '0')}`,
    rent: charge(usd(index < 6 ? 650 : 700), gel(1755 + index * 7)),
    utilities: [charge(gel(180 - index * 12)), charge(gel(64)), charge(gel(35 + index * 3))]
  }))
  const times = <T>(count: number, make: (index: number) => T) =>
    Array.from({ length: count }, (_, i) => make(i))
  const month = (index: number) => ({ period: months[index % months.length]!.period })
  return {
    members: [
      { id: 'a', displayName: 'Алиса' },
      { id: 'b', displayName: 'Дима' },
      { id: 'c', displayName: 'ნინო' },
      { id: 'd', displayName: 'Константин-Александр Преображенский-Длинный' },
      { id: 'e', displayName: 'Том' }
    ],
    months,
    purchases: [
      ...times(31, (i) => purchase('Корм для кота', 'a', month(i))),
      ...times(24, (i) => purchase(['Кофе в зёрнах', 'Молоко', 'Яйца'][i % 3]!, 'b', month(i))),
      ...times(9, (i) => purchase('Средство моющее', 'c', { ...month(i), hour: 2 })),
      ...times(4, (i) => purchase('ყავა', 'd', month(i))),
      purchase('Сушилка для белья напольная, складная, с крыльями и отделением для носков', 'b', {
        period: '2026-10',
        amount: charge(gel(389))
      })
    ],
    choresDone: [
      { memberId: 'a', count: 6 },
      { memberId: 'd', count: 14 }
    ],
    messages: [
      ...times(37, (i) => [message('a', i * 60, month(i)), message('bot', i * 60 + 1, month(i))]),
      ...times(58, (i) => [
        message('b', (i + 100) * 60, { names: true, ...month(i) }),
        message('bot', (i + 100) * 60 + 1, month(i))
      ])
    ].flat(),
    anonymousMessages: 12,
    quotes: [
      'Меня никто не спрашивал, но пицца в четыре утра — это уже завтрак.',
      'Записал. Осудил. Но записал.',
      'По моим расчётам, туалетная бумага закончится раньше, чем этот спор. Предлагаю сделать паузу, выпить чаю и вернуться к обсуждению графика уборки, когда все немного остынут и перестанут писать капсом.'
    ]
  }
}
