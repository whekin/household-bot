import type { HouseholdConfigurationRepository, HouseholdTopicRole } from '@household/ports'

/**
 * The thread a household's messages about `role` go to: its bound topic, or null for
 * the main chat (General in a forum, the group itself otherwise). A message never goes
 * missing for want of a topic.
 */
export async function topicThreadFor(
  repository: Pick<HouseholdConfigurationRepository, 'getHouseholdTopicBinding'>,
  householdId: string,
  role: HouseholdTopicRole
): Promise<string | null> {
  return (await repository.getHouseholdTopicBinding(householdId, role))?.telegramThreadId ?? null
}
