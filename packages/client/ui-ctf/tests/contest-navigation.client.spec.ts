import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ZeContestDashboard, ZeContestSummary } from '@deepseek-ai/dsh-ctf/client'
import { createContestCatalog } from '../src/client/contest-catalog.ts'
import { createContestMonitor } from '../src/client/contest-monitor.ts'
import { createContestSource } from '../src/client/contest-source.ts'
import { schedulerPolicySchema } from '@deepseek-ai/dsh-ctf/src/policy.ts'

const dashboard: ZeContestDashboard = {
  workspace: '/workspace/das', platformId: 'ctf2', contestId: 'contest-1', title: 'DAS Finals',
  coordinatorSessionId: 'coordinator-1', manifestPath: '/workspace/das/.ze-contest-manifest.json',
  status: 'running', questions: [],
}
const contest: ZeContestSummary = {
  platformId: 'ctf2', platformName: 'CTF² / DASCTF', workspace: dashboard.workspace,
  contestId: dashboard.contestId, title: dashboard.title, status: 'running', completedCount: 0, questionCount: 0,
}

afterEach(() => { vi.useRealTimers() })

describe('contest navigation', () => {
  it('restores existing contest pages from the Host and opens each fixed workspace independently', async () => {
    const other = { ...contest, workspace: '/workspace/das-other', contestId: 'contest-2', title: 'Other finals' }
    const open = vi.fn()
    const catalog = createContestCatalog(async () => ({ ok: true, value: [contest, other] }), open)
    await catalog.loadContests()
    expect(catalog.hooks.contests.getSnapshot().contests).toEqual([contest, other])
    catalog.openContest(contest)
    catalog.openContest(other)
    expect(open.mock.calls).toEqual([[contest], [other]])
    catalog.retain({ ...dashboard, status: 'completed' }, contest.platformName)
    expect(catalog.hooks.contests.getSnapshot().contests).toHaveLength(2)
    expect(open).toHaveBeenLastCalledWith({ ...contest, status: 'completed' })
  })

  it('keeps existing entries on list failure and ignores requests that settle after disposal', async () => {
    const open = vi.fn()
    const catalog = createContestCatalog(async () => { throw new Error('offline') }, open)
    catalog.retain(dashboard, contest.platformName)
    await catalog.loadContests()
    expect(catalog.hooks.contests.getSnapshot()).toMatchObject({ contests: [contest], loading: false, error: '' })
    catalog.dispose()
    catalog.retain({ ...dashboard, workspace: '/workspace/late' }, 'Late')
    expect(open).toHaveBeenCalledOnce()
  })

  it('polls only a visible contest and releases timers when leaving or unloading the page', async () => {
    vi.useFakeTimers()
    const read = vi.fn(async () => ({ ok: true as const, value: dashboard }))
    const source = createContestSource({
      read, platforms: async () => ({ ok: true, value: [] }), discover: vi.fn(), start: vi.fn(), review: vi.fn(),
      readScheduler: async () => ({ ok: true, value: { workspace: dashboard.workspace, policy: schedulerPolicySchema.parse({}) } }),
      saveScheduler: vi.fn(),
    })
    const monitor = createContestMonitor(source, dashboard.workspace, () => 5_000)
    expect(read).not.toHaveBeenCalled()
    const unsubscribe = monitor.observable.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledWith({ workspace: '/workspace/das' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(read).toHaveBeenCalledTimes(2)
    unsubscribe()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(read).toHaveBeenCalledTimes(2)
    const leave = monitor.observable.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(3)
    monitor.dispose()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(read).toHaveBeenCalledTimes(3)
    leave()
  })
})
