import { Badge } from '@/components/ui/badge'
import { Sheet } from '@/components/ui/dialog'
import { useDashboard } from '@/app/dashboard-context'
import { useI18n } from '@/i18n/context'
import type { Copy } from '@/i18n'
import type { MiniAppTopicBinding } from '@/api'

export function topicRoleLabel(role: MiniAppTopicBinding['role'], copy: Copy): string {
  const labels: Record<MiniAppTopicBinding['role'], string> = {
    purchase: copy.topicPurchase,
    feedback: copy.topicFeedback,
    payments: copy.topicPayments,
    chores: copy.topicChores
  }
  return labels[role] ?? role
}

function TopicGroup({
  topics,
  copy,
  bound
}: {
  topics: readonly MiniAppTopicBinding[]
  copy: Copy
  bound: boolean
}) {
  if (topics.length === 0) return null

  return (
    <div className="space-y-2">
      {topics.map((topic) => (
        <div
          key={topic.role}
          className={`flex items-center justify-between gap-3 rounded-xl bg-elevated px-3 py-2.5 ${
            bound ? '' : 'opacity-60'
          }`}
        >
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-foreground">
              {topicRoleLabel(topic.role, copy)}
            </p>
            {bound && topic.topicName ? (
              <p className="truncate text-xs text-faint">{topic.topicName}</p>
            ) : null}
          </div>
          <Badge tone={bound ? 'primary' : 'neutral'}>
            {bound ? copy.topicBound : copy.topicUnbound}
          </Badge>
        </div>
      ))}
    </div>
  )
}

export function TopicsSheet({
  open,
  onOpenChange
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { adminSettings } = useDashboard()
  const { copy } = useI18n()

  const topics = adminSettings?.topics ?? []
  const connectedTopics = topics.filter((topic) => Boolean(topic.telegramThreadId))
  const unboundTopics = topics.filter((topic) => !topic.telegramThreadId)

  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={copy.topicBindingsTitle}>
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">{copy.topicBindingsBody}</p>
        <p className="text-xs text-faint">
          {copy.houseTopicsHint
            .replace('{connected}', String(connectedTopics.length))
            .replace('{total}', String(topics.length))}
        </p>

        <TopicGroup topics={connectedTopics} copy={copy} bound />
        <TopicGroup topics={unboundTopics} copy={copy} bound={false} />
      </div>
    </Sheet>
  )
}
