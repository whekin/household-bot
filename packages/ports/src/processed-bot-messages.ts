export interface ClaimProcessedBotMessageInput {
  householdId: string
  source: string
  sourceMessageKey: string
  payloadHash?: string | null
}

export interface ClaimProcessedBotMessageResult {
  claimed: boolean
}

export interface ReleaseProcessedBotMessageInput {
  householdId: string
  source: string
  sourceMessageKey: string
}

export interface ProcessedBotMessageRepository {
  /** A duplicate means another send committed. A failed send rolls back its claim. */
  deliverOnce<T>(
    input: ClaimProcessedBotMessageInput,
    send: () => Promise<T>
  ): Promise<{ sent: true; result: T } | { sent: false }>
  claimMessage(input: ClaimProcessedBotMessageInput): Promise<ClaimProcessedBotMessageResult>
  releaseMessage(input: ReleaseProcessedBotMessageInput): Promise<void>
}
