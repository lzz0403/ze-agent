// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ZeContestDashboard, ZeContestPlatformOption, ZeContestPlatformPreview } from '@deepseek-ai/dsh-ctf/client'
import { ContestPlatformPage, type ContestPlatformPageProps } from '../src/client/ContestPlatformPage.tsx'
import { createContestSource } from '../src/client/contest-source.ts'
import { createContestFormStore } from '../src/client/form-store.ts'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const workspace = 'D:\\ctf\\finals'
const platform: ZeContestPlatformOption = {
  id: 'cyber-arena',
  name: 'Cyber Arena',
  configured: true,
  missingEnvironment: [],
}
const preview: ZeContestPlatformPreview = {
  platformId: platform.id,
  platformName: platform.name,
  coordinatorWorkspace: workspace,
  contestId: 'attempt-1',
  title: 'Cyber Arena Finals',
  participant: 'Ze Agent',
  attemptId: 'attempt-1',
  expiresAt: '2026-12-11T23:00:00+08:00',
  environmentLimit: 3,
  totalPoints: 500,
  questions: [{
    id: 'web-100',
    title: 'Warmup Web',
    description: 'Solve the warmup.',
    workspace: `${workspace}\\questions\\web-100`,
    points: 100,
    flagCount: 1,
    correctFlagCount: 0,
    completed: false,
    difficulty: 'easy',
    containerStatus: 'stopped',
  }],
}
const dashboard: ZeContestDashboard = {
  platformId: platform.id,
  workspace,
  manifestPath: `${workspace}\\.ze-contest-manifest.json`,
  coordinatorSessionId: 'coordinator-1',
  contestId: preview.contestId,
  title: preview.title,
  status: 'running',
  questions: [{
    questionId: 'web-100',
    title: 'Warmup Web',
    workspace: preview.questions[0]!.workspace,
    sessionId: 'expert-1',
    status: 'running',
    submittedFlags: 1,
  }],
}

async function bench(options: { readonly empty?: boolean; readonly configured?: boolean } = {}) {
  const selectedPlatform = options.configured === false
    ? { ...platform, configured: false, missingEnvironment: ['ARENA_SOLVER_BASE_URL', 'BENCHMARK_TOKEN'] }
    : platform
  const platforms = vi.fn(async () => ({ ok: true as const, value: [selectedPlatform] }))
  const discover = vi.fn(async () => ({ ok: true as const, value: preview }))
  const start = vi.fn(async () => ({ ok: true as const, value: dashboard }))
  const read = vi.fn(async () => ({ ok: true as const, value: options.empty ? null : dashboard }))
  const source = createContestSource({ platforms, discover, start, read })
  await source.loadPlatforms()
  const store = createContestFormStore().create()
  const openSession = vi.fn()
  const props = {
    useContest: bindSnapshotSelector(source.hooks.contest),
    loadPlatforms: source.loadPlatforms,
    discoverContest: source.discoverContest,
    startContest: source.startContest,
    loadContest: source.loadContest,
    openSession,
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    t: makeTranslate(zh),
  } as Partial<ContestPlatformPageProps> as ContestPlatformPageProps
  return { props, platforms, discover, start, read, openSession }
}

describe('contest platform page', () => {
  it('validates the coordinator workspace before discovery', async () => {
    const { props, discover } = await bench()
    render(<ContestPlatformPage {...props} />)

    fireEvent.click(await screen.findByRole('button', { name: '同步题目' }))

    expect(screen.getByRole('alert').textContent).toContain('请填写总调度器工作区')
    expect(discover).not.toHaveBeenCalled()
  })

  it('discovers Cyber Arena challenges, starts orchestration, and opens native Sessions', async () => {
    const { props, discover, start, openSession } = await bench()
    render(<ContestPlatformPage {...props} />)
    fireEvent.change(screen.getByLabelText('总调度器工作区'), { target: { value: workspace } })

    fireEvent.click(await screen.findByRole('button', { name: '同步题目' }))

    expect((await screen.findByText('Warmup Web')).textContent).toBe('Warmup Web')
    expect(discover).toHaveBeenCalledWith({ workspace, platformId: 'cyber-arena' })
    fireEvent.click(screen.getByRole('button', { name: '启动比赛' }))
    expect((await screen.findByText('题目与攻击专家')).textContent).toBe('题目与攻击专家')
    expect(start).toHaveBeenCalledWith({
      workspace,
      source: { kind: 'platform', platformId: 'cyber-arena' },
    })
    fireEvent.click(screen.getByRole('button', { name: '打开总调度器' }))
    fireEvent.click(screen.getByRole('button', { name: '打开攻击专家' }))
    expect(openSession).toHaveBeenNthCalledWith(1, 'coordinator-1')
    expect(openSession).toHaveBeenNthCalledWith(2, 'expert-1')
  })

  it('keeps platform credentials out of the form and explains missing injected variables', async () => {
    const { props } = await bench({ configured: false })
    render(<ContestPlatformPage {...props} />)

    expect(await screen.findByText(/ARENA_SOLVER_BASE_URL, BENCHMARK_TOKEN/)).toBeTruthy()
    expect(screen.queryByLabelText(/Token/i)).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '同步题目' }).disabled).toBe(true)
  })

  it('shows a dedicated empty state when loading an unused workspace', async () => {
    const { props, read } = await bench({ empty: true })
    render(<ContestPlatformPage {...props} />)
    fireEvent.change(screen.getByLabelText('总调度器工作区'), { target: { value: workspace } })

    fireEvent.click(screen.getByRole('button', { name: '载入状态' }))

    expect((await screen.findByRole('alert')).textContent).toContain('该工作区还没有比赛状态')
    expect(read).toHaveBeenCalledWith({ workspace })
  })
})
