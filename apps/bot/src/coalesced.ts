/**
 * Runs `work` for a key one at a time. Calls made meanwhile share one more run, which
 * starts after the current one and so sees everything that happened before it. `work`
 * reports its own failures; one that throws anyway does not cancel the run after it.
 */
export function coalesced(work: (key: string) => Promise<void>): (key: string) => void {
  const again = new Map<string, boolean>()
  return (key) => {
    if (again.has(key)) {
      again.set(key, true)
      return
    }
    again.set(key, false)
    void (async () => {
      try {
        do {
          again.set(key, false)
          await work(key).catch(() => {})
        } while (again.get(key))
      } finally {
        again.delete(key)
      }
    })()
  }
}
