import type { AiBudgetState, AiModel, AiRequestDecision } from '@household/domain'

/** Spend and settings of the one OpenAI key. `day` is a UTC date, `YYYY-MM-DD`. */
export interface AiBudgetRepository {
  getState(day: string): Promise<AiBudgetState>
  /**
   * Runs `decide` on the current state and records the cost it reserves as one atomic step,
   * so concurrent requests and settings changes cannot slip a request past a cap. `today` is
   * asked once the request's turn has come; `day` is its answer, and the one to settle on.
   */
  reserve(
    today: () => string,
    decide: (state: AiBudgetState) => AiRequestDecision
  ): Promise<{ decision: AiRequestDecision; revision: number; day: string }>
  /** Replaces a reservation with the real cost, on the day it was reserved. */
  settle(input: { day: string; reservedMicroUsd: bigint; actualMicroUsd: bigint }): Promise<void>
  /** Applies to the next request. Saving the same values changes nothing. */
  updateSettings(input: { mainModel?: AiModel; monthlyLimitMicroUsd?: bigint }): Promise<void>
  /**
   * True only the first time for this day or month (`period`) under these settings: after an
   * admin changes them, the same thing can be worth reporting again.
   */
  reportOnce(input: {
    event: 'economy' | 'paused'
    period: string
    revision: number
  }): Promise<boolean>
}
