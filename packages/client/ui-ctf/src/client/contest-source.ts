/** Authoritative browser mirror of one contest coordinator workspace. */
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ZeContestDashboard, ZeContestDiscoverRequest, ZeContestPlatformOption, ZeContestPlatformPreview,
  ZeContestReadRequest, ZeContestStartRequest,
} from '@deepseek-ai/dsh-ctf/client'

export interface ContestSnapshot {
  readonly status: 'idle' | 'loading' | 'preview' | 'ready' | 'empty' | 'error'
  readonly action: 'platforms' | 'discover' | 'start' | 'load' | null
  readonly platforms: readonly ZeContestPlatformOption[]
  readonly preview?: ZeContestPlatformPreview
  readonly dashboard?: ZeContestDashboard
  readonly failure?: 'platforms' | 'discover' | 'start' | 'load'
}

export interface ContestPlatformInjected {
  readonly hooks: { readonly contest: HostObservable<ContestSnapshot> }
  readonly loadPlatforms: () => Promise<void>
  readonly discoverContest: (request: ZeContestDiscoverRequest) => Promise<void>
  readonly startContest: (request: ZeContestStartRequest) => Promise<void>
  readonly loadContest: (request: ZeContestReadRequest) => Promise<void>
  readonly openSession: (sessionId: string) => void
}

interface ContestSourceDependencies {
  readonly platforms: () => Promise<RemoteResult<ZeContestPlatformOption[]>>
  readonly discover: (request: ZeContestDiscoverRequest) => Promise<RemoteResult<ZeContestPlatformPreview>>
  readonly start: (request: ZeContestStartRequest) => Promise<RemoteResult<ZeContestDashboard>>
  readonly read: (request: ZeContestReadRequest) => Promise<RemoteResult<ZeContestDashboard | null>>
}

/** Build a stable external store around contest Remote calls. */
export function createContestSource(deps: ContestSourceDependencies): Omit<ContestPlatformInjected, 'openSession'> {
  let snapshot: ContestSnapshot = { status: 'idle', action: null, platforms: [] }
  let epoch = 0
  const listeners = new Set<() => void>()
  const publish = (next: ContestSnapshot): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const settleDashboard = async (
    action: 'start' | 'load',
    call: () => Promise<RemoteResult<ZeContestDashboard | null>>,
  ): Promise<void> => {
    const current = ++epoch
    const { failure: _failure, ...visible } = snapshot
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
      publish({ ...snapshot, status: 'error', action: null, failure: action })
      return
    }
    const { failure: _settledFailure, dashboard: _dashboard, ...settled } = snapshot
    publish(result.value === null
      ? { ...settled, status: 'empty', action: null }
      : { ...settled, status: 'ready', action: null, dashboard: result.value })
  }
  const loadPlatforms = async (): Promise<void> => {
    const current = ++epoch
    const { failure: _failure, ...visible } = snapshot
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
      publish({ ...snapshot, status: 'error', action: null, failure: 'platforms' })
      return
    }
    const { failure: _settledFailure, ...settled } = snapshot
    publish({ ...settled, status: 'idle', action: null, platforms: result.value })
  }
  const discoverContest = async (request: ZeContestDiscoverRequest): Promise<void> => {
    const current = ++epoch
    const { failure: _failure, preview: _preview, ...visible } = snapshot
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
      publish({ ...snapshot, status: 'error', action: null, failure: 'discover' })
      return
    }
    const { failure: _settledFailure, ...settled } = snapshot
    publish({ ...settled, status: 'preview', action: null, preview: result.value })
  }
  return {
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
