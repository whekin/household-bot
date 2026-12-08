/**
 * The scheduler service calls /jobs with the shared secret, in its own header or as
 * a bearer token.
 */
export function createSchedulerRequestAuthorizer(options: { sharedSecret: string }): {
  authorize: (request: Request) => Promise<boolean>
} {
  const sharedSecret = options.sharedSecret.trim()

  return {
    authorize: async (request) => {
      if (!sharedSecret) return false
      if (request.headers.get('x-household-scheduler-secret') === sharedSecret) return true

      const header = request.headers.get('authorization')
      return header?.startsWith('Bearer ') === true && header.slice(7).trim() === sharedSecret
    }
  }
}
