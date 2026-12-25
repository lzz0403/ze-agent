/** Authoritative browser mirror of one contest coordinator workspace. */
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ZeContestDashboard, ZeContestDiscoverRequest, ZeContestPlatformOption, ZeContestPlatformPreview,
  ZeContestReadRequest, ZeContestStartRequest, ZeSchedulerSettings, ZeSchedulerSettingsRequest,
  ZeContestReviewRequest,
} from '@deepseek-ai/dsh-ctf/client'

/**
 * Observable contest page data and the latest operation outcome.
 */
export interface ContestSnapshot {
  readonly status: 'idle' | 'loading' | 'preview' | 'ready' | 'empty' | 'error'
  readonly action: 'platforms' | 'discover' | 'start' | 'load' | 'settings' | 'save-settings' | 'review' | null
  readonly platforms: readonly ZeContestPlatformOption[]
  readonly preview?: ZeContestPlatformPreview
  readonly dashboard?: ZeContestDashboard
  readonly settings?: ZeSchedulerSettings
  readonly settingsSaved?: boolean
  readonly failure?: 'platforms' | 'discover' | 'start' | 'load' | 'settings' | 'save-settings' | 'review'
  readonly failureDetail?: string
}

/**
 * Host-backed contest operations and native Session navigation exposed to the page.
 */
export interface ContestPlatformInjected {
  readonly hooks: { readonly contest: HostObservable<ContestSnapshot> }
  readonly loadPlatforms: () => Promise<void>
  readonly discoverContest: (request: ZeContestDiscoverRequest) => Promise<void>
  readonly startContest: (request: ZeContestStartRequest) => Promise<void>
  readonly loadContest: (request: ZeContestReadRequest) => Promise<void>
  readonly loadScheduler: (request: ZeContestReadRequest) => Promise<void>
  readonly saveScheduler: (request: ZeSchedulerSettingsRequest) => Promise<void>
  readonly reviewQuestion: (request: ZeContestReviewRequest) => Promise<void>
  readonly openSession: (sessionId: string) => void
}

interface ContestSourceDependencies {
  readonly opened?: (dashboard: ZeContestDashboard) => void
  readonly review: (request: ZeContestReviewRequest) => Promise<RemoteResult<ZeContestDashboard>>
  readonly readScheduler: (request: ZeContestReadRequest) => Promise<RemoteResult<ZeSchedulerSettings>>
  readonly saveScheduler: (request: ZeSchedulerSettingsRequest) => Promise<RemoteResult<ZeSchedulerSettings>>
  readonly platforms: () => Promise<RemoteResult<ZeContestPlatformOption[]>>
  readonly discover: (request: ZeContestDiscoverRequest) => Promise<RemoteResult<ZeContestPlatformPreview>>
  readonly start: (request: ZeContestStartRequest) => Promise<RemoteResult<ZeContestDashboard>>
  readonly read: (request: ZeContestReadRequest) => Promise<RemoteResult<ZeContestDashboard | null>>
}

/**
 * Build a stable external store around contest Remote calls.
 * @param deps - Host Remote operations used by the observable browser source.
 * @returns Observable browser source with stable contest actions.
 */
export function createContestSource(deps: ContestSourceDependencies): Omit<ContestPlatformInjected, 'openSession'> {
  let snapshot: ContestSnapshot = { status: 'idle', action: null, platforms: [] }
  let epoch = 0
  const listeners = new Set<() => void>()
  const publish = (next: ContestSnapshot): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const settleDashboard = async (
    action: 'start' | 'load' | 'review',
    call: () => Promise<RemoteResult<ZeContestDashboard | null>>,
  ): Promise<void> => {
    const current = ++epoch
    const { failure: _failure, failureDetail: _detail, ...visible } = snapshot
    publish({ ...visible, status: 'loading', action })
    let result: RemoteResult<ZeContestDashboard | null>
    try {
      result = await call()
    } catch (_error: unknown) {
      if (current === epoch) publish({ ...snapshot, status: 'error', action: null, failure: action })
      return
    }
    if (current !== epoch) return
    if (!result.ok) {
      publish({ ...snapshot, status: 'error', action: null, failure: action, failureDetail: result.error.message })
      return
    }
    const { failure: _settledFailure, failureDetail: _settledDetail, dashboard: _dashboard, ...settled } = snapshot
    publish(result.value === null
      ? { ...settled, status: 'empty', action: null }
      : { ...settled, status: 'ready', action: null, dashboard: result.value })
    if (result.value !== null && (action === 'start' || action === 'load')) deps.opened?.(result.value)
  }
  const loadPlatforms = async (): Promise<void> => {
    const current = ++epoch
    const { failure: _failure, failureDetail: _detail, ...visible } = snapshot
    publish({ ...visible, status: 'loading', action: 'platforms' })
    let result: RemoteResult<ZeContestPlatformOption[]>
    try {
      result = await deps.platforms()
    } catch (_error: unknown) {
      if (current === epoch) publish({ ...snapshot, status: 'error', action: null, failure: 'platforms' })
      return
    }
    if (current !== epoch) return
    if (!result.ok) {
      publish({ ...snapshot, status: 'error', action: null, failure: 'platforms', failureDetail: result.error.message })
      return
    }
    const { failure: _settledFailure, failureDetail: _settledDetail, ...settled } = snapshot
    publish({ ...settled, status: 'idle', action: null, platforms: result.value })
  }
  const discoverContest = async (request: ZeContestDiscoverRequest): Promise<void> => {
    const current = ++epoch
    const { failure: _failure, failureDetail: _detail, preview: _preview, ...visible } = snapshot
    publish({ ...visible, status: 'loading', action: 'discover' })
    let result: RemoteResult<ZeContestPlatformPreview>
    try {
      result = await deps.discover(request)
    } catch (_error: unknown) {
      if (current === epoch) publish({ ...snapshot, status: 'error', action: null, failure: 'discover' })
      return
    }
    if (current !== epoch) return
    if (!result.ok) {
      publish({ ...snapshot, status: 'error', action: null, failure: 'discover', failureDetail: result.error.message })
      return
    }
    const { failure: _settledFailure, failureDetail: _settledDetail, ...settled } = snapshot
    publish({ ...settled, status: 'preview', action: null, preview: result.value })
  }
  const settleSettings = async (action: 'settings' | 'save-settings', call: () => Promise<RemoteResult<ZeSchedulerSettings>>): Promise<void> => {
    const current = ++epoch
    const { failure: _failure, failureDetail: _detail, ...visible } = snapshot
    publish({ ...visible, status: 'loading', action })
    let result: RemoteResult<ZeSchedulerSettings>
    try { result = await call() } catch (_error: unknown) {
      if (current === epoch) publish({ ...snapshot, status: 'error', action: null, failure: action })
      return
    }
    if (current !== epoch) return
    if (!result.ok) { publish({ ...snapshot, status: 'error', action: null, failure: action, failureDetail: result.error.message }); return }
    const { failure: _settled, failureDetail: _settledDetail, ...retained } = snapshot
    publish({ ...retained, status: 'ready', action: null, settings: result.value, settingsSaved: action === 'save-settings' })
  }
  return {
    reviewQuestion: request => settleDashboard('review', () => deps.review(request)),
    loadScheduler: request => settleSettings('settings', () => deps.readScheduler(request)),
    saveScheduler: request => settleSettings('save-settings', () => deps.saveScheduler(request)),
    hooks: {
      contest: {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    },
    loadPlatforms,
    discoverContest,
    startContest: request => settleDashboard('start', () => deps.start(request)),
    loadContest: request => settleDashboard('load', () => deps.read(request)),
  }
}
