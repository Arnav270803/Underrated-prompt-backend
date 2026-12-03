import { createAvatarService } from './avatars'
import { createCurationService } from './curation'
import { createDeletionService } from './deletion'
import { createEngagementService } from './engagement'
import { createImageService } from './images'
import { createModerationService } from './moderation'
import { createProfileService } from './profiles'
import { createPromptService } from './prompts'
import { createSkillService } from './skills'
import type { Deps } from './types'
import { createUploadService } from './uploads'
import { createVisitorSourcesService } from './visitor-sources'

export type { Deps, Identity, Visitor } from './types'

export function createServices(deps: Deps) {
  return {
    engagement: createEngagementService(deps),
    profiles: createProfileService(deps),
    avatars: createAvatarService(deps),
    uploads: createUploadService(deps),
    images: createImageService(deps),
    prompts: createPromptService(deps),
    skills: createSkillService(deps),
    moderation: createModerationService(deps),
    curation: createCurationService(deps),
    deletion: createDeletionService(deps),
    visitorSources: createVisitorSourcesService(deps),
  }
}

export type Services = ReturnType<typeof createServices>
