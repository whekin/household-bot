import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { Temporal } from '@household/domain'
import { createDbClient, schema } from '@household/db'

import { createDbChoreRepository } from './chore-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

integration('a chore is posted once per due date and done once per press', async () => {
  const client = createDbClient(databaseUrl!)
  const { repository, close } = createDbChoreRepository(databaseUrl!)
  const householdId = crypto.randomUUID()
  const memberId = crypto.randomUUID()
  const sponge = crypto.randomUUID()
  const snow = crypto.randomUUID()
  const doneAt = Temporal.Instant.from('2026-12-08T09:00:00Z')
  try {
    await client.db.insert(schema.households).values({ id: householdId, name: 'Chores' })
    await client.db.insert(schema.members).values({
      id: memberId,
      householdId,
      telegramUserId: '1',
      displayName: 'Стас'
    })
    const input = { title: 'Поменять губку', intervalDays: 14, dueDate: '2026-12-08' }
    await repository.create(householdId, sponge, input, 30)
    await repository.create(
      householdId,
      snow,
      { title: 'Почистить двор', intervalDays: null, dueDate: '2026-12-10' },
      30
    )

    // Posted once: a claim is taken once, given back only while nothing was sent.
    expect((await repository.listUnposted(householdId, '2026-12-08')).map((c) => c.id)).toEqual([
      sponge
    ])
    const post = {
      id: sponge,
      dueDate: '2026-12-08',
      chatId: '-100',
      threadId: '7',
      claimId: crypto.randomUUID()
    }
    expect(await repository.claimPost(post)).toBe(true)
    expect(await repository.claimPost({ ...post, claimId: crypto.randomUUID() })).toBe(false)
    await repository.releasePost(post)
    const again = { ...post, claimId: crypto.randomUUID() }
    expect(await repository.claimPost(again)).toBe(true)
    // The earlier send can neither store into nor release the newer claim.
    expect(await repository.setPostedMessage({ ...post, messageId: '41' })).toBe(false)
    await repository.releasePost(post)
    expect(await repository.setPostedMessage({ ...again, messageId: '42' })).toBe(true)
    await repository.releasePost(again)
    expect(await repository.listUnposted(householdId, '2026-12-08')).toEqual([])

    // Two presses of the same message at once: one records, the other is stale.
    const press = {
      householdId,
      id: sponge,
      memberId,
      doneAt,
      today: '2026-12-08',
      target: { claimId: again.claimId }
    }
    const presses = await Promise.all([repository.complete(press), repository.complete(press)])
    expect(presses.filter((result) => result === null)).toHaveLength(1)
    expect(presses.find((result) => result !== null)).toMatchObject({
      nextDueDate: '2026-12-22',
      chore: {
        lastDoneByName: 'Стас',
        lastDoneAt: '2026-12-08T09:00:00.000Z',
        posted: { dueDate: '2026-12-08', chatId: '-100', threadId: '7', messageId: '42' }
      }
    })
    const [after] = (await repository.list(householdId)).filter((c) => c.id === sponge)
    expect(after).toMatchObject({ dueDate: '2026-12-22', version: 1, posted: null })
    // An old version from the mini app is refused too.
    expect(await repository.complete({ ...press, target: { version: 0 } })).toBeNull()

    // A one-off is deleted once done.
    const cleared = await repository.complete({ ...press, id: snow, target: { version: 0 } })
    expect(cleared).toMatchObject({ nextDueDate: null, chore: { title: 'Почистить двор' } })
    expect((await repository.list(householdId)).map((c) => c.id)).toEqual([sponge])

    // A tap that arrives before the send recorded its message still counts.
    const early = {
      id: sponge,
      dueDate: '2026-12-22',
      chatId: '-100',
      threadId: '7',
      claimId: crypto.randomUUID()
    }
    expect(await repository.claimPost(early)).toBe(true)
    // The button of the earlier reminder does not complete this occurrence.
    expect(await repository.complete({ ...press, today: '2026-12-22' })).toBeNull()
    expect(
      await repository.complete({
        ...press,
        today: '2026-12-22',
        target: { claimId: early.claimId }
      })
    ).toMatchObject({ nextDueDate: '2027-01-05' })
    expect(await repository.setPostedMessage({ ...early, messageId: '50' })).toBe(false)

    // Moving the due date retires the message posted for the old one.
    const move = {
      id: sponge,
      dueDate: '2027-01-05',
      chatId: '-100',
      threadId: '7',
      claimId: crypto.randomUUID()
    }
    expect(await repository.claimPost(move)).toBe(true)
    expect(await repository.setPostedMessage({ ...move, messageId: '43' })).toBe(true)
    const renamed = await repository.update(householdId, sponge, 2, {
      ...input,
      dueDate: '2027-01-05'
    })
    expect(renamed).toMatchObject({ retired: null, chore: { version: 3 } })
    // An editor that opened version 2 cannot save over version 3.
    expect(await repository.update(householdId, sponge, 2, input)).toBe('stale')
    const moved = await repository.update(householdId, sponge, 3, {
      ...input,
      dueDate: '2027-01-06'
    })
    expect(moved).toMatchObject({
      retired: { dueDate: '2027-01-05', messageId: '43' },
      chore: { dueDate: '2027-01-06', version: 4, posted: null }
    })
    expect(await repository.update(crypto.randomUUID(), sponge, 4, input)).toBe('missing')

    // The limit holds when creates race.
    const racing = await Promise.all(
      Array.from({ length: 4 }, () => repository.create(householdId, crypto.randomUUID(), input, 3))
    )
    expect(racing.filter((chore) => chore !== null)).toHaveLength(2)

    // Taken once: a second member is told who has it; only the taker gives it back.
    const other = crypto.randomUUID()
    await client.db.insert(schema.members).values({
      id: other,
      householdId,
      telegramUserId: '2',
      displayName: 'Алиса'
    })
    const current = (await repository.list(householdId)).find((c) => c.id === sponge)!
    const takeInput = {
      householdId,
      id: sponge,
      target: { version: current.version },
      memberId,
      today: current.dueDate,
      at: doneAt
    }
    const taken = await repository.take(takeInput)
    expect(taken).toMatchObject({
      outcome: 'taken',
      chore: { taken: { memberId, name: 'Стас' } }
    })
    const byVersion = { version: taken!.chore.version }
    expect(
      await repository.take({ ...takeInput, target: byVersion, memberId: other })
    ).toMatchObject({ outcome: 'already_taken', chore: { taken: { memberId } } })
    expect(
      await repository.release({ ...takeInput, target: byVersion, memberId: other })
    ).toMatchObject({ outcome: 'not_taker' })
    const released = await repository.release({ ...takeInput, target: byVersion })
    expect(released).toMatchObject({ outcome: 'released', chore: { taken: null } })

    // Skipping moves it on, credits nobody, and refuses a one-off and an old version.
    const skipped = await repository.skip({
      householdId,
      id: sponge,
      version: released!.chore.version,
      memberId,
      today: '2027-01-10',
      at: doneAt
    })
    expect(skipped).toMatchObject({ nextDueDate: '2027-01-24', chore: { taken: null } })
    expect(
      await repository.skip({
        householdId,
        id: sponge,
        version: released!.chore.version,
        memberId,
        today: '2027-01-10',
        at: doneAt
      })
    ).toBe('stale')

    expect(await repository.delete(householdId, sponge, released!.chore.version)).toBeNull()
    expect(await repository.delete(householdId, sponge, released!.chore.version + 1)).toMatchObject(
      { id: sponge }
    )

    // Every completion is kept, even after its chore is gone; the stale presses are not.
    const events = await client.db
      .select()
      .from(schema.householdChoreEvents)
      .where(eq(schema.householdChoreEvents.householdId, householdId))
    expect(
      events
        .map(
          (event) =>
            [
              event.title,
              event.kind,
              event.memberId,
              event.choreId,
              event.occurredAt.toISOString()
            ] as const
        )
        .toSorted((left, right) => left[0].localeCompare(right[0]))
    ).toEqual([
      ['Поменять губку', 'done', memberId, sponge, '2026-12-08T09:00:00.000Z'],
      ['Поменять губку', 'done', memberId, sponge, '2026-12-08T09:00:00.000Z'],
      ['Поменять губку', 'taken', memberId, sponge, '2026-12-08T09:00:00.000Z'],
      ['Поменять губку', 'released', memberId, sponge, '2026-12-08T09:00:00.000Z'],
      ['Поменять губку', 'skipped', memberId, sponge, '2026-12-08T09:00:00.000Z'],
      ['Почистить двор', 'done', memberId, snow, '2026-12-08T09:00:00.000Z']
    ])
  } finally {
    await client.db
      .delete(schema.householdChores)
      .where(eq(schema.householdChores.householdId, householdId))
    await client.db.delete(schema.members).where(eq(schema.members.householdId, householdId))
    await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
    await close()
    await client.close()
  }
})

integration('a nudge is claimed once, and only while the card stands', async () => {
  const client = createDbClient(databaseUrl!)
  const { repository, close } = createDbChoreRepository(databaseUrl!)
  const householdId = crypto.randomUUID()
  const memberId = crypto.randomUUID()
  const id = crypto.randomUUID()
  const at = Temporal.Instant.from('2026-12-10T09:00:00Z')
  try {
    await client.db.insert(schema.households).values({ id: householdId, name: 'Nudges' })
    await client.db
      .insert(schema.members)
      .values({ id: memberId, householdId, telegramUserId: '1', displayName: 'Стас' })
    await repository.create(
      householdId,
      id,
      { title: 'Почистить машинку', intervalDays: 45, dueDate: '2026-12-08' },
      30
    )
    const claimId = crypto.randomUUID()
    // No message yet: nothing to answer.
    expect(
      await repository.claimPost({
        id,
        dueDate: '2026-12-08',
        chatId: '-100',
        threadId: '7',
        claimId
      })
    ).toBe(true)
    expect(await repository.claimNudge({ id, version: 0, claimId, kind: 'open' })).toBe(false)
    expect(await repository.setPostedMessage({ id, claimId, messageId: '7' })).toBe(true)

    expect(await repository.claimNudge({ id, version: 0, claimId, kind: 'open' })).toBe(true)
    expect(await repository.claimNudge({ id, version: 0, claimId, kind: 'open' })).toBe(false)
    const taker = { version: 0, kind: 'taker' as const, takenBy: memberId, takenAt: at.toString() }
    expect(await repository.claimNudge({ id, claimId, ...taker })).toBe(false)

    const version = (await repository.list(householdId))[0]!.version
    await repository.take({
      householdId,
      id,
      target: { version },
      memberId,
      today: '2026-12-10',
      at
    })
    taker.version = version + 1
    // A nudge about someone else's taking does not land on this one.
    expect(
      await repository.claimNudge({ id, claimId, ...taker, takenBy: crypto.randomUUID() })
    ).toBe(false)
    expect(await repository.claimNudge({ id, claimId, ...taker })).toBe(true)
    expect((await repository.list(householdId))[0]!.nudged).toEqual({ open: true, taker: true })
    expect(await repository.claimNudge({ id, claimId: crypto.randomUUID(), ...taker })).toBe(false)
    expect((await repository.list(householdId))[0]!.posted?.at).not.toBeNull()
  } finally {
    await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
    await close()
    await client.close()
  }
})

integration('a one-off chore keeps its deadline; a new deadline asks again', async () => {
  const client = createDbClient(databaseUrl!)
  const { repository, close } = createDbChoreRepository(databaseUrl!)
  const householdId = crypto.randomUUID()
  const id = crypto.randomUUID()
  try {
    await client.db.insert(schema.households).values({ id: householdId, name: 'Deadline' })
    const input = {
      title: 'Купить корм',
      intervalDays: null,
      dueDate: '2026-12-11',
      deadline: '2026-12-12'
    }
    await repository.create(householdId, id, input, 30)
    expect((await repository.list(householdId))[0]).toMatchObject({ deadline: '2026-12-12' })

    const claimId = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
    await repository.claimPost({
      id,
      dueDate: '2026-12-11',
      chatId: '-100',
      threadId: null,
      claimId
    })
    await repository.setPostedMessage({ id, claimId, messageId: '9' })
    expect(await repository.claimNudge({ id, version: 0, claimId, kind: 'open' })).toBe(true)

    // The same deadline keeps the nudge spent; a new one asks again on its own last day.
    let version = (await repository.list(householdId))[0]!.version
    await repository.update(householdId, id, version, { ...input, title: 'Купить корм коту' })
    expect((await repository.list(householdId))[0]!.nudged.open).toBe(true)
    version = (await repository.list(householdId))[0]!.version
    const moved = await repository.update(householdId, id, version, {
      ...input,
      deadline: '2026-12-14'
    })
    expect(moved).toMatchObject({ retired: null, chore: { deadline: '2026-12-14' } })
    expect((await repository.list(householdId))[0]).toMatchObject({
      nudged: { open: false, taker: false },
      posted: { messageId: '9' }
    })

    // A pending nudge for the old deadline must not consume the new one.
    expect(await repository.claimNudge({ id, version, claimId, kind: 'open' })).toBe(false)
    expect(await repository.claimNudge({ id, version: version + 1, claimId, kind: 'open' })).toBe(
      true
    )
    // Clearing it asks nothing new: a nudge already sent stays sent.
    version = (await repository.list(householdId))[0]!.version
    await repository.update(householdId, id, version, { ...input, deadline: null })
    expect((await repository.list(householdId))[0]).toMatchObject({
      deadline: null,
      nudged: { open: true }
    })
  } finally {
    await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
    await close()
    await client.close()
  }
})
