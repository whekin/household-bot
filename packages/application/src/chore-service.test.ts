import { describe, expect, test } from 'bun:test'

import { Temporal } from '@household/domain'

import { ChoreError, createChoreService } from './chore-service'
import { memoryChoreRepository } from './chore-test-fixtures'

const at = Temporal.Instant.from('2026-12-08T09:00:00Z')
const done = { householdId: 'house', memberId: 'stas', at }

function service(newId = () => 'sponge') {
  return createChoreService({
    repository: memoryChoreRepository([], { stas: 'Стас' }).repository,
    newId
  })
}

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => (error instanceof ChoreError ? error.code : error)
  )

describe('chore service', () => {
  test('a chore done late comes due one interval after it was done', async () => {
    const chores = service()
    await chores.save('house', { title: 'Губка', intervalDays: 14, dueDate: '2026-12-05' })
    const result = await chores.complete({
      ...done,
      id: 'sponge',
      target: { version: 0 },
      today: '2026-12-08'
    })
    expect(result.nextDueDate).toBe('2026-12-22')
    expect(result.chore.lastDoneByName).toBe('Стас')
    expect((await chores.list('house'))[0]?.dueDate).toBe('2026-12-22')
  })

  test('a row already done or changed since it was shown is refused', async () => {
    const chores = service()
    await chores.save('house', { title: 'Губка', intervalDays: 7, dueDate: '2026-12-15' })
    const press = { ...done, id: 'sponge', target: { version: 0 }, today: '2026-12-08' }
    // Done early: the next date equals the old one, and the second press still fails.
    expect((await chores.complete(press)).nextDueDate).toBe('2026-12-15')
    expect(await code(chores.complete(press))).toBe('stale')
    // Made a one-off after the member saw it: the old version is no longer done.
    const edit = { id: 'sponge', title: 'Губка', intervalDays: null, dueDate: '2026-12-15' }
    await chores.save('house', { ...edit, version: 1 })
    expect(await code(chores.complete({ ...press, target: { version: 1 } }))).toBe('stale')
    // An editor opened before that change cannot save over it.
    expect(await code(chores.save('house', { ...edit, title: 'Губки', version: 1 }))).toBe('stale')
  })

  test('a one-off chore is gone once done', async () => {
    const chores = service(() => 'snow')
    await chores.save('house', { title: 'Снег', intervalDays: null, dueDate: '2026-12-08' })
    const result = await chores.complete({
      ...done,
      id: 'snow',
      target: { version: 0 },
      today: '2026-12-08'
    })
    expect(result).toMatchObject({ chore: { title: 'Снег' }, nextDueDate: null })
    expect(await chores.list('house')).toEqual([])
  })

  test('a bad title, another household and a full list are refused', async () => {
    let n = 0
    const chores = service(() => `c${n++}`)
    expect(
      await code(chores.save('house', { title: ' ', intervalDays: 7, dueDate: '2026-12-08' }))
    ).toBe('invalid')
    await chores.save('house', { title: 'Губка', intervalDays: 7, dueDate: '2026-12-08' })
    expect(
      await code(
        chores.save('other', {
          id: 'c0',
          version: 0,
          title: 'X',
          intervalDays: 7,
          dueDate: '2026-12-08'
        })
      )
    ).toBe('not_found')
    expect(await code(chores.remove('other', 'c0', 0))).toBe('not_found')
    for (let i = 1; i < 30; i += 1)
      await chores.save('house', { title: `Дело ${i}`, intervalDays: 7, dueDate: '2026-12-08' })
    expect(
      await code(chores.save('house', { title: 'Ещё', intervalDays: 7, dueDate: '2026-12-08' }))
    ).toBe('too_many')
  })
})
