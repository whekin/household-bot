import type { Logger } from '@household/observability'
import type { HouseholdConfigurationRepository } from '@household/ports'
import { GrammyError } from 'grammy'

/**
 * Gives topics the names a role change left pending: the reminders topic became the
 * chores topic, and the payments topic took a clearer name. Runs at start, once per
 * pending name. A rename Telegram refuses (the bot may not manage topics) is dropped
 * and the topic keeps its name; anything else is tried again on the next start.
 */
export async function renamePendingTopics(options: {
  repository: Pick<
    HouseholdConfigurationRepository,
    'listPendingTopicRenames' | 'settleTopicRename'
  >
  renameTopic: (input: { chatId: string; threadId: string; name: string }) => Promise<void>
  logger?: Logger
}): Promise<void> {
  const pending = await options.repository.listPendingTopicRenames()
  for (const topic of pending) {
    const context = {
      householdId: topic.householdId,
      role: topic.role,
      telegramThreadId: topic.telegramThreadId
    }
    try {
      await options.renameTopic({
        chatId: topic.telegramChatId,
        threadId: topic.telegramThreadId,
        name: topic.pendingName
      })
      await options.repository.settleTopicRename({ ...context, renamedTo: topic.pendingName })
      options.logger?.info(
        { event: 'topic_rename.done', ...context, name: topic.pendingName },
        'Renamed a topic'
      )
    } catch (error) {
      // Telegram answers "not modified" when the topic already has this name.
      const alreadyNamed = /TOPIC_NOT_MODIFIED/i.test(
        error instanceof Error ? error.message : String(error)
      )
      if (alreadyNamed) {
        await options.repository.settleTopicRename({ ...context, renamedTo: topic.pendingName })
        continue
      }
      // A plain no (no rights, no such topic) is final; a flood wait or a Telegram
      // outage is not, and the rename waits for the next start.
      if (error instanceof GrammyError && (error.error_code === 400 || error.error_code === 403)) {
        await options.repository.settleTopicRename({ ...context, renamedTo: null })
        options.logger?.warn(
          { event: 'topic_rename.refused', ...context, name: topic.pendingName, error },
          'Telegram refused to rename a topic; rename it by hand'
        )
        continue
      }
      options.logger?.warn(
        { event: 'topic_rename.failed', ...context, error },
        'Could not rename a topic; will try again on the next start'
      )
    }
  }
}
