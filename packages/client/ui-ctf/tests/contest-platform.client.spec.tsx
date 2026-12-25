// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ZeContestDashboard, ZeContestPlatformOption, ZeContestPlatformPreview } from '@deepseek-ai/dsh-ctf/client'
import { ContestDetailPage, type ContestDetailPageProps } from '../src/client/ContestDetailPage.tsx'
import { createContestCatalog } from '../src/client/contest-catalog.ts'
import { ContestPlatformPage, type ContestPlatformPageProps } from '../src/client/ContestPlatformPage.tsx'
import { schedulerPolicySchema } from '@deepseek-ai/dsh-ctf/src/policy.ts'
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
const tsecbench: ZeContestPlatformOption = {
  id: 'tsecbench',
  name: 'TSecBench',
  configured: false,
  missingEnvironment: ['BENCHMARK_BASE_URL', 'BENCHMARK_TOKEN'],
  connectionFields: [
    { key: 'baseUrl', label: 'Benchmark Base URL', secret: false, required: true },
    { key: 'benchmarkToken', label: 'Benchmark Token', secret: true, required: true },
  ],
}
const ctf2: ZeContestPlatformOption = {
  id: 'ctf2', name: 'CTF² / DASCTF', configured: false, missingEnvironment: [],
  connectionFields: [
    { key: 'baseUrl', label: 'CTF² Base URL', secret: false, required: false },
    { key: 'agentToken', label: 'CTF² Agent Token', secret: true, required: true },
    { key: 'competitionId', label: 'Competition ID', secret: false, required: false },
  ],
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

async function bench(options: {
  readonly empty?: boolean
  readonly configured?: boolean
  readonly selectedPlatform?: ZeContestPlatformOption
  readonly discoveryError?: string
  readonly questions?: ZeContestDashboard['questions']
  readonly schedulerActive?: boolean
  readonly concurrencyLimit?: number
} = {}) {
  const selectedPlatform = options.selectedPlatform ?? (options.configured === false
    ? { ...platform, configured: false, missingEnvironment: ['ARENA_SOLVER_BASE_URL', 'BENCHMARK_TOKEN'] }
    : platform)
  const selectedPreview = { ...preview, platformId: selectedPlatform.id, platformName: selectedPlatform.name }
  const selectedDashboard = { ...dashboard, platformId: selectedPlatform.id, questions: options.questions ?? dashboard.questions,
    ...options.schedulerActive === undefined ? {} : { schedulerActive: options.schedulerActive } }
  const platforms = vi.fn(async () => ({ ok: true as const, value: [selectedPlatform] }))
  const discover = vi.fn(async () => options.discoveryError === undefined
    ? { ok: true as const, value: selectedPreview }
    : { ok: false as const, error: Object.assign(new Error(options.discoveryError), {
      code: 'ze-ctf/input-invalid' as const, details: { code: 'ZE_CTF_INVALID_INPUT' as const }, isDSHRemoteError: true as const,
    }) })
  const start = vi.fn(async () => ({ ok: true as const, value: selectedDashboard }))
  const read = vi.fn(async () => ({ ok: true as const, value: options.empty ? null : selectedDashboard }))
  let savedPolicy = schedulerPolicySchema.parse({})
  const settings = () => ({ workspace, policy: savedPolicy,
    ...options.concurrencyLimit === undefined ? {} : { platformConcurrencyLimit: options.concurrencyLimit,
      effectiveConcurrency: Math.min(savedPolicy.concurrency, options.concurrencyLimit) } })
  const readScheduler = vi.fn(async () => ({ ok: true as const, value: settings() }))
  const saveScheduler = vi.fn(async (request: import('@deepseek-ai/dsh-ctf/client').ZeSchedulerSettingsRequest) => {
    savedPolicy = request.policy
    return { ok: true as const, value: settings() }
  })
  const review = vi.fn(async () => ({ ok: true as const, value: selectedDashboard }))
  const openContest = vi.fn()
  const catalog = createContestCatalog(async () => ({ ok: true, value: [] }), openContest)
  const source = createContestSource({ platforms, discover, start, read, readScheduler, saveScheduler, review,
    opened: (value) => { catalog.retain(value, selectedPlatform.name) } })
  await source.loadPlatforms()
  const store = createContestFormStore().create()
  const openSession = vi.fn()
  const props = {
    useContest: bindSnapshotSelector(source.hooks.contest),
    useContests: bindSnapshotSelector(catalog.hooks.contests),
    loadContests: () => catalog.loadContests(),
    openContest: catalog.openContest,
    loadPlatforms: source.loadPlatforms,
    discoverContest: source.discoverContest,
    startContest: source.startContest,
    loadContest: source.loadContest,
    loadScheduler: source.loadScheduler,
    saveScheduler: source.saveScheduler,
    reviewQuestion: source.reviewQuestion,
    openSession,
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    t: makeTranslate(zh),
  } as Partial<ContestPlatformPageProps> as ContestPlatformPageProps
  const detailProps = {
    ...props, workspace, platformName: selectedPlatform.name, openPlatforms: vi.fn(),
  } as Partial<ContestDetailPageProps> as ContestDetailPageProps
  return { props, detailProps, source, catalog, openContest, platforms, discover, start, read,
    openSession, readScheduler, saveScheduler, review }
}

describe('contest platform page', () => {
  it('keeps requested concurrency five after saving and reloading while explaining the platform cap', async () => {
    const { detailProps, source, saveScheduler } = await bench({ concurrencyLimit: 1 })
    await source.loadContest({ workspace })
    await source.loadScheduler({ workspace })
    render(<ContestDetailPage {...detailProps} />)
    fireEvent.change(screen.getByLabelText('同时运行题目'), { target: { value: '5' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并应用' }))
    await screen.findByText('已保存并应用')
    expect(saveScheduler.mock.calls[0]?.[0].policy.concurrency).toBe(5)
    expect(screen.getByText(/设置并发 5 · 平台上限 1 · 实际可调度 1/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '载入调度配置' }))
    expect(await screen.findByRole('button', { name: '保存并应用' })).toHaveProperty('disabled', true)
    expect(screen.getByLabelText('同时运行题目')).toHaveProperty('value', '5')
  })
  it('distinguishes saved progress from a resumed scheduler after a Host restart', async () => {
    const { detailProps, source } = await bench({ schedulerActive: false })
    await source.loadContest({ workspace })
    render(<ContestDetailPage {...detailProps} />)
    expect(screen.getByRole('status').textContent).toContain('当前显示已保存的比赛进度')
    expect(screen.getAllByText('待恢复')).toHaveLength(2)
    expect(screen.queryByText('运行中')).toBeNull()
  })
  it('shows environment cleanup and errors in the contest page without hiding the retained history', async () => {
    const { detailProps, source, openSession } = await bench({ questions: [{
      ...dashboard.questions[0]!, status: 'stopping', environment: {
        status: 'closing', targets: [], error: 'CTF² environment cleanup is still pending; the slot remains occupied.',
      },
    }] })
    await source.loadContest({ workspace })
    render(<ContestDetailPage {...detailProps} />)
    expect(screen.getByText('正在释放资源')).toBeTruthy()
    expect(screen.getByText('靶机状态：closing')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('slot remains occupied')
    fireEvent.click(screen.getByRole('button', { name: '打开攻击专家' }))
    expect(openSession).toHaveBeenCalledWith('expert-1')
  })
  it('shows retained reviews and sends explicit recovery actions without restarting the contest', async () => {
    const questions: ZeContestDashboard['questions'] = [{
      questionId: 'q1', title: 'Needs review', workspace, sessionId: 'expert-1', status: 'review_failed', submittedFlags: 1,
      budget: { steps: 60, nextStepReview: 60, remainingPhaseSeconds: 120, reviewStatus: 'failed',
        reviewId: 'q1:1:1', reviewReason: 'steps', reviewError: 'Coordinator timed out', calls: 65, allowance: 60, maxCalls: 0,
        elapsedSeconds: 180, extensions: 0, progress: 1, generation: 1, reason: 'review failed; target retained' },
    }]
    const { detailProps, source, review, start } = await bench({ questions })
    await source.loadContest({ workspace })
    render(<ContestDetailPage {...detailProps} />)
    expect(await screen.findByText('复审失败，资源已保留')).toBeTruthy()
    expect(screen.getByText(/Coordinator timed out/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试复审' }))
    expect(review).toHaveBeenCalledWith({ workspace, questionId: 'q1', action: 'retry' })
    await screen.findByRole('button', { name: '暂停并释放' })
    fireEvent.click(screen.getByRole('button', { name: '暂停并释放' }))
    expect(review).toHaveBeenCalledWith({ workspace, questionId: 'q1', action: 'pause' })
    expect(start).not.toHaveBeenCalled()
  })
  it('accepts a remote-only CTF² connection through the native competition form', async () => {
    const { props, discover, start } = await bench({ selectedPlatform: ctf2 })
    render(<ContestPlatformPage {...props} />)
    fireEvent.change(screen.getByLabelText('总调度器工作区'), { target: { value: workspace } })
    expect(screen.getByText('此平台使用远程连接，请填写下方接入信息')).toBeTruthy()
    const sync = screen.getByRole<HTMLButtonElement>('button', { name: '同步题目' })
    expect(sync.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('CTF² Agent Token'), { target: { value: 'remote-agent-token' } })
    expect(screen.getByLabelText<HTMLInputElement>('CTF² Agent Token').type).toBe('password')
    fireEvent.click(sync)
    await screen.findByText('Warmup Web')
    expect(discover).toHaveBeenCalledWith({ workspace, platformId: 'ctf2', connection: { agentToken: 'remote-agent-token' } })
    fireEvent.click(screen.getByRole('button', { name: '启动比赛' }))
    expect(start).toHaveBeenCalledWith({ workspace, source: { kind: 'platform', platformId: 'ctf2', connection: { agentToken: 'remote-agent-token' } } })
    expect(screen.queryByText('remote-agent-token')).toBeNull()
  })
  it('requires another sync after changing remote credentials or competition selection', async () => {
    const { props, start } = await bench({ selectedPlatform: ctf2 })
    render(<ContestPlatformPage {...props} />)
    fireEvent.change(screen.getByLabelText('总调度器工作区'), { target: { value: workspace } })
    fireEvent.change(screen.getByLabelText('CTF² Agent Token'), { target: { value: 'token' } })
    fireEvent.click(screen.getByRole('button', { name: '同步题目' }))
    await screen.findByText('Warmup Web')
    fireEvent.change(screen.getByLabelText('Competition ID'), { target: { value: 'different-competition' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '启动比赛' }).disabled).toBe(true)
    expect(screen.queryByText('Warmup Web')).toBeNull()
    expect(start).not.toHaveBeenCalled()
  })
  it('shows the platform diagnostic when competition discovery needs operator input', async () => {
    const { props } = await bench({ selectedPlatform: ctf2, discoveryError: 'Set Competition ID: Finals (example-id)' })
    render(<ContestPlatformPage {...props} />)
    fireEvent.change(screen.getByLabelText('总调度器工作区'), { target: { value: workspace } })
    fireEvent.change(screen.getByLabelText('CTF² Agent Token'), { target: { value: 'token' } })
    fireEvent.click(screen.getByRole('button', { name: '同步题目' }))
    expect(await screen.findByText(/Set Competition ID: Finals/)).toBeTruthy()
  })
  it('loads effective limits, rejects invalid drafts, and saves changes for this workspace', async () => {
    const { detailProps, source, saveScheduler } = await bench()
    await source.loadContest({ workspace })
    const view = render(<ContestDetailPage {...detailProps} />)
    fireEvent.click(screen.getByRole('button', { name: '载入调度配置' }))
    const initial = await screen.findByLabelText('初始步数复审阈值')
    expect((initial as HTMLInputElement).value).toBe('60')
    expect(within(screen.getByRole('region', { name: '预算与调度' })).getAllByRole<HTMLInputElement>('spinbutton')
      .map(input => [input.getAttribute('aria-label'), input.value])).toMatchSnapshot()
    fireEvent.change(initial, { target: { value: '121' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并应用' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('请填写有效整数'))
    expect(saveScheduler).not.toHaveBeenCalled()
    fireEvent.change(initial, { target: { value: '80' } })
    fireEvent.change(screen.getByLabelText('同时运行题目'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并应用' }))
    expect(await screen.findByRole('status')).toHaveProperty('textContent', '已保存并应用')
    expect(saveScheduler.mock.calls[0]?.[0]).toMatchObject({
      workspace, policy: { initialSteps: 80, concurrency: 2, circuitMs: 1800000, phaseMs: 300000 },
    })
    view.rerender(<ContestDetailPage {...detailProps} workspace="D:\\other" />)
    expect(screen.queryByLabelText('初始步数复审阈值')).toBeNull()
  })

  it('explains paused shared budgets and preserves access to the archived expert', async () => {
    const questions: ZeContestDashboard['questions'] = [{
      questionId: 'q1', title: 'Paused challenge', workspace, sessionId: 'old-expert', status: 'paused', submittedFlags: 0,
      budget: { steps: 12, nextStepReview: 60, remainingPhaseSeconds: 0, reviewStatus: 'resolved', calls: 12, allowance: 60, maxCalls: 0, elapsedSeconds: 300, extensions: 0, progress: 0, generation: 1,
        reason: 'no new evidence within the progress window' },
    }]
    const { detailProps, source, openSession } = await bench({ questions })
    await source.loadContest({ workspace })
    render(<ContestDetailPage {...detailProps} />)
    expect(await screen.findByText('已暂停')).toBeTruthy()
    expect(screen.getByText(/共享步数 12/)).toBeTruthy()
    expect(screen.getByText(/调度记录：no new evidence/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '打开攻击专家' }))
    expect(openSession).toHaveBeenCalledWith('old-expert')
  })
  it('validates the coordinator workspace before discovery', async () => {
    const { props, discover } = await bench()
    render(<ContestPlatformPage {...props} />)

    fireEvent.click(await screen.findByRole('button', { name: '同步题目' }))

    expect(screen.getByRole('alert').textContent).toContain('请填写总调度器工作区')
    expect(discover).not.toHaveBeenCalled()
  })

  it('discovers Cyber Arena challenges, starts orchestration, and opens native Sessions', async () => {
    const { props, detailProps, discover, start, openSession, openContest } = await bench()
    render(<ContestPlatformPage {...props} />)
    fireEvent.change(screen.getByLabelText('总调度器工作区'), { target: { value: workspace } })

    fireEvent.click(await screen.findByRole('button', { name: '同步题目' }))

    expect((await screen.findByText('Warmup Web')).textContent).toBe('Warmup Web')
    expect(discover).toHaveBeenCalledWith({ workspace, platformId: 'cyber-arena' })
    fireEvent.click(screen.getByRole('button', { name: '启动比赛' }))
    await screen.findByRole('button', { name: '查看比赛调度' })
    expect(screen.queryByText('题目与攻击专家')).toBeNull()
    expect(openContest).toHaveBeenCalledWith(expect.objectContaining({ workspace, platformName: 'Cyber Arena' }))
    render(<ContestDetailPage {...detailProps} />)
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

  it('accepts a local TSecBench connection and keeps it out of the preview', async () => {
    const { props, discover, start } = await bench({ selectedPlatform: tsecbench })
    render(<ContestPlatformPage {...props} />)
    fireEvent.change(screen.getByLabelText('总调度器工作区'), { target: { value: workspace } })

    const syncButton = await screen.findByRole<HTMLButtonElement>('button', { name: '同步题目' })
    expect(syncButton.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Benchmark Base URL'), {
      target: { value: 'https://benchmark.example.com' },
    })
    fireEvent.change(screen.getByLabelText('Benchmark Token'), { target: { value: 'local-task-token' } })
    expect(screen.getByLabelText<HTMLInputElement>('Benchmark Token').type).toBe('password')
    expect(syncButton.disabled).toBe(false)

    fireEvent.click(syncButton)
    expect((await screen.findByText('Warmup Web')).textContent).toBe('Warmup Web')
    expect(discover).toHaveBeenCalledWith({
      workspace,
      platformId: 'tsecbench',
      connection: { baseUrl: 'https://benchmark.example.com', benchmarkToken: 'local-task-token' },
    })
    expect(screen.queryByText('local-task-token')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '启动比赛' }))
    expect(start).toHaveBeenCalledWith({
      workspace,
      source: {
        kind: 'platform',
        platformId: 'tsecbench',
        connection: { baseUrl: 'https://benchmark.example.com', benchmarkToken: 'local-task-token' },
      },
    })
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
