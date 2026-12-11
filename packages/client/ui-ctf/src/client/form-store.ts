/** Page-owned platform contest configuration draft. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'

export interface ContestFormState {
  workspace: string
  platformId: string
}

type ContestFormActions = {
  workspaceSet: (draft: ContestFormState, value: string) => void
  platformSet: (draft: ContestFormState, value: string) => void
}

/** Create one independent platform contest draft. */
export function createContestFormStore(): EngineStoreHandle<ContestFormState, ContestFormActions> {
  return defineStore({
    init: (): ContestFormState => ({ workspace: '', platformId: '' }),
    actions: {
      workspaceSet: (draft, value: string) => { draft.workspace = value },
      platformSet: (draft, value: string) => { draft.platformId = value },
    },
  })
}
