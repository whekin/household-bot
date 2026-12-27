import { expect, test } from 'bun:test'

import { factChanges } from './helpers'

const fact = (key: string, body = key) => ({ key, title: key, body })

test('factChanges touches only what this sheet changed', () => {
  const opened = [fact('wifi'), fact('trash'), fact('landlord')]
  expect(factChanges(opened, opened)).toEqual({ removedKeys: [], changed: [] })
  // Someone else's fact is in neither list, so it is never up for deletion.
  expect(factChanges(opened, [fact('wifi', 'new password'), fact('landlord')])).toEqual({
    removedKeys: ['trash'],
    changed: [fact('wifi', 'new password')]
  })
  expect(
    factChanges([fact('wifi')], [fact('wi-fi'), { key: '', title: ' Кот ', body: ' Рыжий ' }])
  ).toEqual({
    removedKeys: ['wifi'],
    changed: [
      { key: 'wi-fi', title: 'wi-fi', body: 'wi-fi' },
      { title: 'Кот', body: 'Рыжий' }
    ]
  })
  // An unfinished draft is neither saved nor taken for a removal.
  expect(factChanges([fact('wifi')], [fact('wifi', ' ')])).toEqual({ removedKeys: [], changed: [] })
})
