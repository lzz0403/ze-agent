/** Host-owned contest navigation, independent of any page's connection draft. */
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ZeContestDashboard, ZeContestSummary } from '@deepseek-ai/dsh-ctf/client'

/** Credential-free list state retained across native page navigation. */
export interface ContestCatalogSnapshot {
  readonly contests: readonly ZeContestSummary[]
  readonly loading: boolean
  readonly error?: string
}

/** Navigation callbacks and their framework-bound observable. */
export interface ContestCatalogInjected {
  readonly hooks: { readonly contests: HostObservable<ContestCatalogSnapshot> }
  readonly loadContests: () => Promise<void>
  readonly openContest: (contest: ZeContestSummary) => void
}

/**
 * Retain registered contests without storing connection values in the browser.
 * @param list - Owner-only Host listing of registered contest workspaces.
 * @param open - Register and select the native contest page.
 * @returns Catalog observable, navigation actions, and successful-launch admission.
 */
export function createContestCatalog(list: () => Promise<RemoteResult<ZeContestSummary[]>>,
  open: (contest: ZeContestSummary) => void) {
  let snapshot: ContestCatalogSnapshot = { contests: [], loading: false }
  let epoch = 0
  let disposed = false
  const listeners = new Set<() => void>()
  const publish = (next: ContestCatalogSnapshot): void => { snapshot = next; for (const listener of listeners) listener() }
  const retain = (dashboard: ZeContestDashboard, platformName: string): void => {
    if (disposed) return
    const contest: ZeContestSummary = {
      platformId: dashboard.platformId, platformName, workspace: dashboard.workspace,
      contestId: dashboard.contestId, title: dashboard.title, status: dashboard.status,
      questionCount: dashboard.questions.length,
      completedCount: dashboard.questions.filter(question => question.status === 'completed').length,
    }
    ++epoch
    publish({ contests: [...snapshot.contests.filter(item => item.workspace !== contest.workspace), contest], loading: false })
    open(contest)
  }
  return {
    dispose: (): void => { disposed = true; ++epoch; listeners.clear() },
    retain,
    openContest: open,
    hooks: { contests: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    } },
    async loadContests(): Promise<void> {
      if (disposed) return
      const current = ++epoch
      publish({ contests: snapshot.contests, loading: true })
      try {
        const result = await list()
        if (current !== epoch) return
        publish(result.ok ? { contests: result.value, loading: false }
          : { contests: snapshot.contests, loading: false, error: result.error.message })
      } catch (_error) {
        if (current === epoch) publish({ contests: snapshot.contests, loading: false, error: '' })
      }
    },
  }
}
