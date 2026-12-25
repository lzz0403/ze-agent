/** Visible contest pages refresh read-only Host state without starting model work. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ContestPlatformInjected, ContestSnapshot } from './contest-source.ts'

/**
 * Poll only while a contest page has subscribers; release timers and ignore stale lifetimes.
 * @param source - Page-owned Host actions and authoritative mirror.
 * @param workspace - Fixed coordinator identity for this page.
 * @param refreshIntervalMs - Read the live delay after each settled read.
 * @returns Framework observable and plugin-owned teardown.
 */
export function createContestMonitor(source: Omit<ContestPlatformInjected, 'openSession'>,
  workspace: string, refreshIntervalMs: () => number): { observable: HostObservable<ContestSnapshot>; dispose: () => void } {
  let subscribers = 0
  let lifetime = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const stop = (): void => { lifetime++; if (timer !== undefined) clearTimeout(timer); timer = undefined }
  const read = async (generation: number, initial: boolean): Promise<void> => {
    if (disposed || generation !== lifetime) return
    if (source.hooks.contest.getSnapshot().action !== null) {
      timer = setTimeout(() => { void read(generation, initial) }, refreshIntervalMs())
      return
    }
    await source.loadContest({ workspace })
    if (generation !== lifetime) return
    if (initial && source.hooks.contest.getSnapshot().status === 'ready') await source.loadScheduler({ workspace })
    if (generation !== lifetime) return
    timer = setTimeout(() => { void read(generation, false) }, refreshIntervalMs())
  }
  return {
    observable: {
      getSnapshot: () => source.hooks.contest.getSnapshot(),
      subscribe(listener) {
        const unsubscribe = source.hooks.contest.subscribe(listener)
        if (!disposed && ++subscribers === 1) void read(++lifetime, true)
        return () => { unsubscribe(); subscribers--; if (subscribers === 0) stop() }
      },
    },
    dispose: () => { disposed = true; stop() },
  }
}
