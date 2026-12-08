import { createScheduledDispatchService } from '@household/application'
import type {
  HouseholdConfigurationRepository,
  ScheduledDispatchRepository
} from '@household/ports'

import type { BotRuntimeConfig } from '../config'
import { createSelfHostedScheduledDispatchScheduler } from '../self-hosted-scheduled-dispatch-scheduler'

export function createScheduledDispatchRuntime(input: {
  runtime: Pick<BotRuntimeConfig, 'scheduledDispatchEnabled'>
  repository: ScheduledDispatchRepository | null
  householdConfigurationRepository: HouseholdConfigurationRepository | null
}) {
  const scheduler = input.runtime.scheduledDispatchEnabled
    ? createSelfHostedScheduledDispatchScheduler()
    : null

  const service =
    input.repository && scheduler && input.householdConfigurationRepository
      ? createScheduledDispatchService({
          repository: input.repository,
          scheduler,
          householdConfigurationRepository: input.householdConfigurationRepository
        })
      : null

  return {
    scheduler,
    service
  }
}
