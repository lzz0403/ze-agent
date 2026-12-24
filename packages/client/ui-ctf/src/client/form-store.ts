/** Page-owned platform contest configuration draft. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'

/**
 * Page-owned connection draft; credentials are not persisted to workspace files.
 */
export interface ContestFormState {
  workspace: string
  platformId: string
  connection: Record<string, string>
}

type ContestFormActions = {
  workspaceSet: (draft: ContestFormState, value: string) => void
  platformSet: (draft: ContestFormState, value: string) => void
  connectionSet: (draft: ContestFormState, key: string, value: string) => void
}

/**
 * Create one independent platform contest draft.
 * @returns Independent native store for this page draft.
 */
export function createContestFormStore(): EngineStoreHandle<ContestFormState, ContestFormActions> {
  return defineStore({
    init: (): ContestFormState => ({ workspace: '', platformId: '', connection: {} }),
    actions: {
      workspaceSet: (draft, value: string) => { draft.workspace = value },
      platformSet: (draft, value: string) => {
        draft.platformId = value
        draft.connection = {}
      },
      connectionSet: (draft, key: string, value: string) => { draft.connection[key] = value },
    },
  })
}
