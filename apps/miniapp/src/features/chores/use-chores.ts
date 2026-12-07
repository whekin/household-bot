import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { miniAppApiError, MiniAppApiError, postMiniApp } from '@/api/client'
import { useSession } from '@/app/session-context'
import { useToast } from '@/components/toast'
import { useI18n } from '@/i18n/context'
import { formatFriendlyDate } from '@/lib/dates'
import { addDays, type Chore, type ChoresResponse } from './chores-model'

export type ChoreCommand =
  | { operation: 'list' }
  | {
      operation: 'save'
      /** An edit names the chore and the version the editor opened. */
      id?: string
      version?: number
      title: string
      intervalDays: number | null
      dueDate: string
    }
  | { operation: 'delete'; id: string }
  | { operation: 'done'; id: string; version: number }

function localToday(): string {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}

/* The demo keeps one in-memory household, so a change survives leaving the screen. */
let demo: ChoresResponse | null = null

function demoChores(): ChoresResponse {
  if (!demo) {
    const today = localToday()
    demo = {
      today,
      chores: [
        {
          id: 'sponge',
          title: 'Поменять губку',
          intervalDays: 14,
          dueDate: today,
          version: 0,
          lastDoneDate: addDays(today, -15),
          lastDoneByName: 'Алиса'
        },
        {
          id: 'filter',
          title: 'Почистить фильтр кондиционера',
          intervalDays: 30,
          dueDate: addDays(today, 9),
          version: 0,
          lastDoneDate: addDays(today, -21),
          lastDoneByName: 'Стас'
        }
      ]
    }
  }
  return demo
}

function runDemo(command: ChoreCommand, me: string): ChoresResponse {
  const state = demoChores()
  let chores = [...state.chores]
  if (command.operation === 'save') {
    const values = {
      title: command.title.trim(),
      intervalDays: command.intervalDays,
      dueDate: command.dueDate
    }
    chores = command.id
      ? chores.map((chore) =>
          chore.id === command.id ? { ...chore, ...values, version: chore.version + 1 } : chore
        )
      : [
          ...chores,
          {
            id: crypto.randomUUID(),
            ...values,
            version: 0,
            lastDoneDate: null,
            lastDoneByName: null
          }
        ]
  }
  if (command.operation === 'delete') chores = chores.filter((chore) => chore.id !== command.id)
  if (command.operation === 'done') {
    chores = chores.flatMap((chore): Chore[] => {
      if (chore.id !== command.id) return [chore]
      if (chore.intervalDays === null) return []
      return [
        {
          ...chore,
          dueDate: addDays(state.today, chore.intervalDays),
          version: chore.version + 1,
          lastDoneDate: state.today,
          lastDoneByName: me
        }
      ]
    })
  }
  chores.sort((a, b) => a.dueDate.localeCompare(b.dueDate))
  demo = { ...state, chores }
  return structuredClone(demo)
}

/*
 * Home and the chores screen share one cache. Each change's answer is a full snapshot;
 * an answer to an earlier change must not land over a later one. Changes that overlap
 * can still answer with snapshots read in either order, so each answer is followed by a
 * fresh fetch.
 */
let issued = 0
let applied = 0

export function choresQueryKey(isDemo: boolean, initData: string | undefined) {
  return ['miniapp', 'chores', isDemo ? 'demo' : (initData ?? '')] as const
}

/**
 * The household's chores, shared by Home and the chores screen. Every change answers
 * with the fresh list.
 */
export function useChores() {
  const { initData, readySession, handleMiniAppRequestError } = useSession()
  const queryClient = useQueryClient()
  const { copy, locale } = useI18n()
  const { showToast } = useToast()
  const isDemo = readySession?.mode === 'demo'
  const key = choresQueryKey(isDemo, initData)
  const [busy, setBusy] = useState<string | null>(null)

  async function send(command: ChoreCommand): Promise<ChoresResponse> {
    if (isDemo) return runDemo(command, readySession?.member.displayName ?? '—')
    const { response, payload } = await postMiniApp<ChoresResponse & { error?: string }>(
      '/api/miniapp/chores',
      { initData, ...command }
    )
    if (!response.ok) throw miniAppApiError(response, payload, 'Could not load chores')
    return payload
  }

  const query = useQuery({
    queryKey: key,
    queryFn: () => send({ operation: 'list' }),
    enabled: Boolean(readySession) && (isDemo || Boolean(initData)),
    refetchInterval: () => (document.hidden ? false : 60_000)
  })

  useEffect(() => {
    if (query.error) handleMiniAppRequestError(query.error)
  }, [query.error, handleMiniAppRequestError])

  function failure(command: ChoreCommand, error: unknown): string {
    const code = error instanceof MiniAppApiError ? error.message : ''
    if (code === 'stale' && command.operation === 'save') return copy.choreChanged
    if (code === 'stale' || code === 'not_found') return copy.choresStale
    if (code === 'too_many') return copy.choresTooMany
    return copy.choresFailed
  }

  /**
   * Runs a change and says how it went; true once the server has it. `saved` may read the
   * server's answer, so the message matches what was stored.
   */
  async function run(
    command: ChoreCommand,
    tag: string,
    saved?: string | ((fresh: ChoresResponse) => string)
  ): Promise<boolean> {
    let answer: ChoresResponse | null = null
    setBusy(tag)
    const order = ++issued
    try {
      const fresh = await send(command)
      answer = fresh
      // A list fetch still in flight read the old state; it must not replace this answer.
      await queryClient.cancelQueries({ queryKey: key })
      if (order > applied) {
        applied = order
        queryClient.setQueryData(key, fresh)
      }
      void queryClient.invalidateQueries({ queryKey: key })
    } catch (error) {
      if (!handleMiniAppRequestError(error)) showToast(failure(command, error), 'error')
      // Someone else may have changed it: show what is there now.
      void queryClient.invalidateQueries({ queryKey: key })
      return false
    } finally {
      setBusy(null)
    }
    if (saved) showToast(typeof saved === 'function' ? saved(answer!) : saved, 'success')
    return true
  }

  async function markDone(chore: Chore): Promise<boolean> {
    return run(
      { operation: 'done', id: chore.id, version: chore.version },
      `done:${chore.id}`,
      (fresh) => {
        // The next date as the server stored it, counted from the household's today.
        const next = fresh.chores.find((item) => item.id === chore.id)?.dueDate
        return next
          ? copy.choresDoneNextToast.replace('{date}', formatFriendlyDate(next, locale))
          : copy.choresDoneToast
      }
    )
  }

  return {
    chores: query.data?.chores ?? [],
    today: query.data?.today ?? localToday(),
    loading: query.isPending,
    loadFailed: query.isError,
    retry: () => void query.refetch(),
    busy,
    run,
    markDone
  }
}
