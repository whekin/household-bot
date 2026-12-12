import {
  choreState,
  formatDayDisplay,
  normalizeChore,
  Temporal,
  type ChoreInput
} from '@household/domain'
import type { ToolSessionToolDefinition } from './openai-tool-session'

import type { BotLocale } from './i18n'
import { choreCopy } from './i18n/chores'
import type { ChoreView } from './chores'

/**
 * What the assistant may do with the household's chores: the mini app's own operations,
 * so the group card stays in step with every change.
 */
export interface ChoreAgentAccess {
  list(householdId: string, memberId: string): Promise<{ chores: ChoreView[]; today: string }>
  save(
    householdId: string,
    input: ChoreInput & ({ id?: undefined } | { id: string; version: number })
  ): Promise<unknown>
  remove(householdId: string, id: string, version: number): Promise<unknown>
  done(input: ChoreMemberInput): Promise<unknown>
  take(input: ChoreMemberInput): Promise<unknown>
  release(input: ChoreMemberInput): Promise<unknown>
  skip(input: ChoreMemberInput): Promise<unknown>
}

interface ChoreMemberInput {
  householdId: string
  id: string
  version: number
  memberId: string
}

export const CHORE_ACTION_TYPES = [
  'create_chore',
  'update_chore',
  'delete_chore',
  'chore_action'
] as const
export type ChoreActionType = (typeof CHORE_ACTION_TYPES)[number]

const MEMBER_ACTIONS = ['take', 'release', 'done', 'skip'] as const
type ChoreMemberAction = (typeof MEMBER_ACTIONS)[number]

export const CHORE_AGENT_PROMPT = [
  '- Household chores (cleaning the washing machine every 45 days, changing the sponge) live in list_chores. Answer chore questions ("что на этой неделе?", "кто последний чистил фильтр?") only from it.',
  '- Members discuss chores among themselves: do not join that talk. Act only when asked to (see Addressing), then use propose_chore, update_chore, delete_chore or chore_action. Each only posts a confirmation card.',
  '- Turn the agreed rhythm into whole days: «раз в неделю» 7, «раз в полтора месяца» 45, «раз в месяц» 30; a one-off chore has interval_days null. first_date and due_date are YYYY-MM-DD in the household local date; when no date is named, the first time is today.',
  '- «до 12 декабря включительно», «к пятнице», «не позже 15-го» on a one-off chore is its deadline (the last day, inclusive): pass deadline as that date and first_date today unless another start is named. Repeating chores have no deadline.',
  '- In the chores topic (Topic role: chores), a message said to you that names something to do («купить корм коту», «надо почистить фильтр», «заведи дело …») asks for a chore: call propose_chore right away, a one-off unless a rhythm is named. Do not just agree in words. Telling a housemate the same thing, even right after talking to you, is not a request: stay silent.',
  '- For several changes ask which one to do first. A timed message is a reminder, even in the chores topic.',
  '- «Я почистил стиралку», «беру губку», «верни» are chore_action done / take / release for the sender, when said to you. Telling a housemate the same thing, even right after talking to you, is not a request: stay silent. For a request to skip in a group, direct the member to the chore in the app. Find the chore id with list_chores first; ask one short question when it is unclear which chore is meant.'
].join('\n')

export function choreToolDefinitions(): readonly ToolSessionToolDefinition[] {
  return [
    {
      name: 'list_chores',
      description:
        "The household chores: each id, title, rhythm (interval_days, null for a one-off), next due date, a one-off chore's deadline (last day, inclusive), whether it is due or late, who took it on now, and who did it last and when. Today is the household local date.",
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'propose_chore',
      description:
        'Post a confirmation card that adds a chore. Nothing is saved until a person presses the button.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'What to do, one short line' },
          interval_days: {
            type: ['integer', 'null'],
            description: 'Repeat every N days (1–365); null for a one-off chore'
          },
          first_date: { type: 'string', description: 'YYYY-MM-DD, the first time it is due' },
          deadline: {
            type: ['string', 'null'],
            description:
              'One-off chores only: YYYY-MM-DD, the last day it may be done on (inclusive); null or absent without one'
          }
        },
        required: ['title', 'interval_days', 'first_date'],
        additionalProperties: false
      }
    },
    {
      name: 'update_chore',
      description:
        'Post a confirmation card that changes a chore: its title, rhythm, next due date or deadline (null removes it). Pass only what changes.',
      parameters: {
        type: 'object',
        properties: {
          chore_id: { type: 'string' },
          title: { type: 'string' },
          interval_days: { type: ['integer', 'null'] },
          due_date: { type: 'string', description: 'YYYY-MM-DD' },
          deadline: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null to remove' }
        },
        required: ['chore_id'],
        additionalProperties: false
      }
    },
    {
      name: 'delete_chore',
      description: 'Post a confirmation card that deletes a chore.',
      parameters: {
        type: 'object',
        properties: { chore_id: { type: 'string' } },
        required: ['chore_id'],
        additionalProperties: false
      }
    },
    {
      name: 'chore_action',
      description:
        'Post a confirmation card for the sender: take the chore on, give it back, mark it done, or skip this time of a repeating chore. Taking and skipping need the chore to be due.',
      parameters: {
        type: 'object',
        properties: {
          chore_id: { type: 'string' },
          action: { type: 'string', enum: [...MEMBER_ACTIONS] }
        },
        required: ['chore_id', 'action'],
        additionalProperties: false
      }
    }
  ]
}

/** A card the assistant would post: what it says, and what the confirmation does. */
export type ChoreProposal =
  | {
      summary: string
      /** What the card says once confirmed. */
      resultText: string
      actionType: ChoreActionType
      params: Record<string, unknown>
    }
  | { error: string; [key: string]: unknown }

function text(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** The rhythm asked for: absent, null for once, a number, or 'invalid' for anything else. */
function interval(
  args: Record<string, unknown>,
  key: string
): number | null | undefined | 'invalid' {
  if (!(key in args)) return undefined
  const value = args[key]
  return value === null ? null : typeof value === 'number' ? value : 'invalid'
}

/** The deadline asked for: absent, null to have none, a date, or 'invalid'. */
function deadlineArg(args: Record<string, unknown>): string | null | undefined | 'invalid' {
  if (!('deadline' in args)) return undefined
  const value = args.deadline
  if (value === null) return null
  return typeof value === 'string' && value.trim() ? value.trim() : 'invalid'
}

const MAX_DAYS_AHEAD = 366

/**
 * A date the household can mean: not before today (a year typo would make the chore
 * long overdue at once), and not more than a year ahead.
 */
function dateProblem(date: string, today: string): ChoreProposal | null {
  if (date < today) return { error: 'date_in_past', today }
  const latest = Temporal.PlainDate.from(today).add({ days: MAX_DAYS_AHEAD }).toString()
  return date > latest ? { error: 'date_too_far', today } : null
}

function checked(input: ChoreInput): ChoreInput | null {
  try {
    return normalizeChore(input)
  } catch {
    return null
  }
}

export async function listChoresForAgent(input: {
  chores: ChoreAgentAccess
  householdId: string
  memberId: string
}) {
  const { chores, today } = await input.chores.list(input.householdId, input.memberId)
  return {
    today,
    chores: chores.map((chore) => {
      const { state, days } = choreState(chore.dueDate, today, chore.deadline)
      return {
        id: chore.id,
        title: chore.title,
        interval_days: chore.intervalDays,
        due_date: chore.dueDate,
        ...(chore.deadline ? { deadline: chore.deadline } : {}),
        state,
        ...(state === 'overdue' ? { days_late: -days } : {}),
        taken_by: chore.takenByName,
        last_done: chore.lastDoneDate
          ? { by: chore.lastDoneByName, date: chore.lastDoneDate }
          : null
      }
    })
  }
}

export async function proposeChoreChange(input: {
  tool: 'propose_chore' | 'update_chore' | 'delete_chore' | 'chore_action'
  args: Record<string, unknown>
  chores: ChoreAgentAccess
  householdId: string
  member: { id: string; displayName: string }
  locale: BotLocale
}): Promise<ChoreProposal> {
  const copy = choreCopy[input.locale]
  const day = (date: string) => formatDayDisplay(date, input.locale)

  const { chores, today } = await input.chores.list(input.householdId, input.member.id)

  if (input.tool === 'propose_chore') {
    const intervalDays = interval(input.args, 'interval_days')
    const deadline = deadlineArg(input.args)
    if (intervalDays === undefined || intervalDays === 'invalid' || deadline === 'invalid')
      return { error: 'invalid_chore' }
    const chore = checked({
      title: text(input.args, 'title') ?? '',
      intervalDays,
      dueDate: text(input.args, 'first_date') ?? '',
      deadline: deadline ?? null
    })
    if (!chore) return { error: 'invalid_chore' }
    const problem =
      dateProblem(chore.dueDate, today) ??
      (chore.deadline ? dateProblem(chore.deadline, today) : null)
    if (problem) return problem
    const same = chores.find(
      (existing) => existing.title.toLocaleLowerCase() === chore.title.toLocaleLowerCase()
    )
    if (same) return { error: 'duplicate_title', existing: { id: same.id, title: same.title } }
    const described = [
      chore.title,
      chore.intervalDays === null ? null : copy.every(chore.intervalDays),
      day(chore.dueDate),
      chore.deadline ? day(chore.deadline) : null
    ] as const
    return {
      summary: copy.agentCreate(...described),
      resultText: copy.agentCreated(...described),
      actionType: 'create_chore',
      params: { ...chore }
    }
  }

  const id = text(input.args, 'chore_id')
  const current = chores.find((chore) => chore.id === id)
  if (!current) {
    return { error: 'unknown_chore', known: chores.map(({ id, title }) => ({ id, title })) }
  }

  if (input.tool === 'delete_chore') {
    return {
      summary: copy.agentDelete(current.title),
      resultText: copy.agentDeleted(current.title),
      actionType: 'delete_chore',
      params: { id: current.id, version: current.version }
    }
  }

  if (input.tool === 'update_chore') {
    const intervalDays = interval(input.args, 'interval_days')
    const deadline = deadlineArg(input.args)
    if (intervalDays === 'invalid' || deadline === 'invalid') return { error: 'invalid_chore' }
    const nextInterval = intervalDays === undefined ? current.intervalDays : intervalDays
    const next = checked({
      title: text(input.args, 'title') ?? current.title,
      intervalDays: nextInterval,
      dueDate: text(input.args, 'due_date') ?? current.dueDate,
      // A chore that starts repeating has no deadline any more.
      deadline: deadline !== undefined ? deadline : nextInterval === null ? current.deadline : null
    })
    if (!next) return { error: 'invalid_chore' }
    if (next.dueDate !== current.dueDate) {
      const problem = dateProblem(next.dueDate, today)
      if (problem) return problem
    }
    if (next.deadline && next.deadline !== current.deadline) {
      const problem = dateProblem(next.deadline, today)
      if (problem) return problem
    }
    const changes = [
      next.title !== current.title ? copy.agentRename(next.title) : null,
      next.intervalDays !== current.intervalDays
        ? copy.agentEvery(copy.every(next.intervalDays))
        : null,
      next.dueDate !== current.dueDate ? copy.agentDue(day(next.dueDate)) : null,
      (next.deadline ?? null) !== current.deadline
        ? copy.agentDeadline(next.deadline ? day(next.deadline) : null)
        : null
    ].filter((change): change is string => change !== null)
    if (changes.length === 0) return { error: 'nothing_changes' }
    return {
      summary: copy.agentUpdate(current.title, changes.join(', ')),
      resultText: copy.agentUpdated(current.title, changes.join(', ')),
      actionType: 'update_chore',
      params: { id: current.id, version: current.version, ...next }
    }
  }

  const action = text(input.args, 'action') as ChoreMemberAction | null
  if (!action || !MEMBER_ACTIONS.includes(action)) return { error: 'unknown_action' }
  const due = current.dueDate <= today
  if ((action === 'take' || action === 'skip') && !due) {
    return { error: 'not_due_yet', due_date: current.dueDate }
  }
  if (action === 'skip' && current.intervalDays === null) return { error: 'one_off_cannot_skip' }
  if (action === 'take' && current.takenByMe) return { error: 'already_yours' }
  if (action === 'take' && current.takenByName && !current.takenByMe) {
    return { error: 'already_taken', taken_by: current.takenByName }
  }
  if (action === 'release' && !current.takenByMe) return { error: 'not_taken_by_sender' }
  const name = input.member.displayName
  const [summary, resultText] =
    action === 'take'
      ? [copy.agentTake(current.title, name), copy.agentTook(current.title, name)]
      : action === 'release'
        ? [copy.agentRelease(current.title, name), copy.agentReleased(current.title)]
        : action === 'done'
          ? [copy.agentDone(current.title, name), copy.agentDid(current.title, name)]
          : [copy.agentSkip(current.title), copy.agentSkipped(current.title)]
  return {
    summary,
    resultText,
    actionType: 'chore_action',
    params: { id: current.id, version: current.version, action, memberId: input.member.id }
  }
}

/** Runs a confirmed chore card. The member it credits is the one who asked for it. */
export async function executeChoreAction(input: {
  chores: ChoreAgentAccess
  householdId: string
  actionType: ChoreActionType
  params: Record<string, unknown>
}): Promise<boolean> {
  const { params, householdId } = input
  const id = typeof params.id === 'string' ? params.id : null
  const version = typeof params.version === 'number' ? params.version : null
  const chore = (): ChoreInput => ({
    title: String(params.title ?? ''),
    intervalDays: typeof params.intervalDays === 'number' ? params.intervalDays : null,
    dueDate: String(params.dueDate ?? ''),
    deadline: typeof params.deadline === 'string' ? params.deadline : null
  })
  switch (input.actionType) {
    case 'create_chore':
      await input.chores.save(householdId, chore())
      return true
    case 'update_chore':
      if (!id || version === null) return false
      await input.chores.save(householdId, { ...chore(), id, version })
      return true
    case 'delete_chore':
      if (!id || version === null) return false
      await input.chores.remove(householdId, id, version)
      return true
    case 'chore_action': {
      const memberId = typeof params.memberId === 'string' ? params.memberId : null
      const action = params.action as ChoreMemberAction
      if (!id || version === null || !memberId || !MEMBER_ACTIONS.includes(action)) return false
      await input.chores[action]({ householdId, id, version, memberId })
      return true
    }
  }
}
