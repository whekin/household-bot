import { expect, test } from 'bun:test'

import { coalesced } from './coalesced'

test('calls made during a run share one more run, per key', async () => {
  const runs: string[] = []
  const release: (() => void)[] = []
  const run = coalesced(async (key) => {
    runs.push(key)
    await new Promise<void>((resolve) => release.push(resolve))
  })
  const settle = async () => {
    release.splice(0).forEach((done) => done())
    await Bun.sleep(0)
  }

  run('a')
  run('a')
  run('a')
  run('b')
  expect(runs).toEqual(['a', 'b'])
  await settle()
  expect(runs).toEqual(['a', 'b', 'a'])
  await settle()
  expect(runs).toHaveLength(3)

  run('a')
  expect(runs).toHaveLength(4)
  await settle()
})

test('a run that throws does not lose the one queued behind it', async () => {
  let runs = 0
  const run = coalesced(async () => {
    runs++
    await Bun.sleep(0)
    if (runs === 1) throw new Error('first')
  })
  run('a')
  run('a')
  await Bun.sleep(5)
  expect(runs).toBe(2)
})
