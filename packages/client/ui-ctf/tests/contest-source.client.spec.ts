import { describe, expect, it, vi } from 'vitest'
import type { ZeContestDashboard, ZeContestPlatformOption, ZeContestPlatformPreview } from '@deepseek-ai/dsh-ctf/client'
import { schedulerPolicySchema } from '@deepseek-ai/dsh-ctf/src/policy.ts'
import { createContestSource } from '../src/client/contest-source.ts'

const workspace = 'D:\\ctf\\finals'
const platform: ZeContestPlatformOption = {
  id: 'cyber-arena', name: 'Cyber Arena', configured: true, missingEnvironment: [],
}
const preview: ZeContestPlatformPreview = {
  platformId: platform.id,
  platformName: platform.name,
  coordinatorWorkspace: workspace,
  contestId: 'attempt-1',
  title: 'Finals',
  totalPoints: 500,
  questions: [],
}
const dashboard: ZeContestDashboard = {
  platformId: platform.id,
  workspace,
  manifestPath: `${workspace}\\.ze-contest-manifest.json`,
  coordinatorSessionId: 'coordinator-1',
  contestId: 'attempt-1',
  title: 'Finals',
  status: 'running',
  questions: [],
}

function dependencies() {
  return {
    review: vi.fn(async () => ({ ok: true as const, value: dashboard })),
    readScheduler: vi.fn(async () => ({ ok: true as const, value: { workspace, policy: schedulerPolicySchema.parse({}) } })),
    saveScheduler: vi.fn(async (request: import('@deepseek-ai/dsh-ctf/client').ZeSchedulerSettingsRequest) => ({ ok: true as const, value: request })),
    platforms: vi.fn(async () => ({ ok: true as const, value: [platform] })),
    discover: vi.fn(async () => ({ ok: true as const, value: preview })),
    start: vi.fn(async () => ({ ok: true as const, value: dashboard })),
    read: vi.fn(async () => ({ ok: true as const, value: dashboard as ZeContestDashboard | null })),
  }
}

describe('contest source', () => {
  it('loads platform options and publishes a discovery preview', async () => {
    const deps = dependencies()
    const source = createContestSource(deps)

    await source.loadPlatforms()
    await source.discoverContest({ workspace, platformId: platform.id })

    expect(source.hooks.contest.getSnapshot()).toEqual({
      status: 'preview', action: null, platforms: [platform], preview,
    })
  })

  it('publishes a settled dashboard after platform start', async () => {
    const deps = dependencies()
    const source = createContestSource(deps)
    const listener = vi.fn()
    const dispose = source.hooks.contest.subscribe(listener)
    await source.loadPlatforms()
    await source.discoverContest({ workspace, platformId: platform.id })

    await source.startContest({ workspace, source: { kind: 'platform', platformId: platform.id } })

    expect(deps.start).toHaveBeenCalledOnce()
    expect(source.hooks.contest.getSnapshot()).toEqual({
      status: 'ready', action: null, platforms: [platform], preview, dashboard,
    })
    expect(listener).toHaveBeenCalledTimes(6)
    dispose()
  })

  it('distinguishes an empty workspace from a transport failure', async () => {
    const deps = dependencies()
    deps.read.mockResolvedValueOnce({ ok: true, value: null }).mockRejectedValueOnce(new Error('offline'))
    const source = createContestSource(deps)

    await source.loadContest({ workspace })
    expect(source.hooks.contest.getSnapshot()).toEqual({ status: 'empty', action: null, platforms: [] })

    await source.loadContest({ workspace })
    expect(source.hooks.contest.getSnapshot()).toMatchObject({ status: 'error', action: null, failure: 'load' })
  })
})
