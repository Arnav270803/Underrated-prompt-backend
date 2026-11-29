import { createAvatarService } from './avatars'
import { createCurationService } from './curation'
import { createEngagementService } from './engagement'
import { createModerationService } from './moderation'
import { createProfileService } from './profiles'
import { createPromptService } from './prompts'
import type { Deps } from './types'
import { createUploadService } from './uploads'

export type { Deps, Identity, Visitor } from './types'

export function createServices(deps: Deps) {
  return {
    engagement: createEngagementService(deps),
    profiles: createProfileService(deps),
    avatars: createAvatarService(deps),
    uploads: createUploadService(deps),
    prompts: createPromptService(deps),
    moderation: createModerationService(deps),
    curation: createCurationService(deps),
  }
}

export type Services = ReturnType<typeof createServices>
