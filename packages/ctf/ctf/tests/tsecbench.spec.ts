import { describe, expect, it, vi } from 'vitest'
import { TSecBenchPlatform } from '../src/tsecbench.ts'
import type { ZeQuestionState } from '../src/types.ts'

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

const challenge = {
  unique_code: 'web_sql_injection_01',
  description: 'Read the flag through SQL injection.',
  difficulty: 'easy',
  level: 1,
  total_score: 100,
  flag_count: 2,
  correct_flag_count: 0,
  is_completed: false,
  container_status: 'stopped',
  container_addr: [],
}

const workspace = 'D:\\tsecbench'

function question(): ZeQuestionState {
  return {
    version: 1,
    kind: 'ze-question',
    question: {
      id: challenge.unique_code,
      remoteId: challenge.unique_code,
      title: challenge.unique_code,
      description: challenge.description,
      workspace: `${workspace}\\questions\\web-sql`,
      platform: 'tsecbench',
      metadata: { coordinatorWorkspace: workspace },
    },
    expertSessionId: 'expert-1',
    coordinatorSessionId: 'coordinator-1',
    status: 'running',
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T10:00:00.000Z',
    flags: [],
  }
}

describe('TSecBench platform', () => {
  it('reports hosted readiness and local connection fields without credential values', () => {
    const missing = new TSecBenchPlatform({}, vi.fn())
    const configured = new TSecBenchPlatform({
      BENCHMARK_BASE_URL: 'https://benchmark.example.com',
      BENCHMARK_TOKEN: 'secret-task-token',
    }, vi.fn())

    expect(missing.readiness()).toEqual({
      configured: false,
      missingEnvironment: ['BENCHMARK_BASE_URL', 'BENCHMARK_TOKEN'],
    })
    expect(configured.readiness()).toEqual({ configured: true, missingEnvironment: [] })
    expect(missing.submissionKinds).toEqual(['flag'])
    expect(missing.connectionFields).toEqual([
      expect.objectContaining({ key: 'baseUrl', secret: false, required: true }),
      expect.objectContaining({ key: 'benchmarkToken', secret: true, required: true }),
    ])
    expect(JSON.stringify({ readiness: configured.readiness(), fields: configured.connectionFields }))
      .not.toContain('secret-task-token')
  })

  it('discovers a task from local UI values and retains no credential in the result', async () => {
    const requests: Array<{ readonly url: string; readonly token: string | null }> = []
    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
      requests.push({
        url: String(input),
        token: new Headers(init?.headers).get('BENCHMARK_TOKEN'),
      })
      return json([challenge])
    })
    const platform = new TSecBenchPlatform({}, fetcher)

    const discovered = await platform.discover(workspace, {
      baseUrl: 'https://benchmark.example.com',
      benchmarkToken: 'secret-task-token',
    }, new AbortController().signal)

    expect(discovered.preview).toMatchObject({
      platformId: 'tsecbench',
      platformName: 'TSecBench',
      coordinatorWorkspace: workspace,
      title: 'TSecBench task',
      environmentLimit: 3,
      totalPoints: 100,
    })
    expect(discovered.preview.questions[0]).toMatchObject({
      id: challenge.unique_code,
      points: 100,
      flagCount: 2,
      correctFlagCount: 0,
      difficulty: 'easy',
      level: '1',
    })
    expect(discovered.preview.questions[0]!.workspace).toMatch(/questions[\\/]web_sql_injection_01-[a-f0-9]{10}$/)
    expect(discovered.manifest.questions[0]?.metadata).toMatchObject({
      coordinatorWorkspace: workspace,
      containerAddresses: [],
    })
    expect(requests).toEqual([{
      url: 'https://benchmark.example.com/openapi/v1/challenges',
      token: 'secret-task-token',
    }])
    expect(JSON.stringify(discovered)).not.toContain('secret-task-token')
  })

  it('uses the successful local binding for lifecycle, hint, and flag operations', async () => {
    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      expect(new Headers(init?.headers).get('BENCHMARK_TOKEN')).toBe('secret-task-token')
      if (url.pathname.endsWith('/challenges') && init?.method === 'GET') return json([challenge])
      if (url.pathname.endsWith('/challenges/start')) {
        return json({ unique_code: challenge.unique_code, container_addr: ['10.0.1.5:8080', '10.0.1.6:8081'] })
      }
      if (url.pathname.endsWith('/challenges/hint')) {
        return json({ unique_code: challenge.unique_code, hint: 'Try a single quote.' })
      }
      if (url.pathname.endsWith('/challenges/submit')) {
        return json({
          correct: true,
          awarded: 50,
          cumulative_score: 50,
          correct_flag_count: 1,
          total_flag_count: 2,
          matched_flag_index: 0,
        })
      }
      if (url.pathname.endsWith('/challenges/close')) {
        return json({ unique_code: challenge.unique_code, closed: true })
      }
      throw new Error(`Unexpected request ${url.toString()}`)
    })
    const platform = new TSecBenchPlatform({}, fetcher)
    const signal = new AbortController().signal
    await platform.discover(workspace, {
      baseUrl: 'https://benchmark.example.com/openapi/v1',
      benchmarkToken: 'secret-task-token',
    }, signal)

    await expect(platform.startChallenge(question(), signal)).resolves.toEqual({
      containerStatus: 'available',
      ready: true,
      message: 'TSecBench challenge is ready.',
      target: '10.0.1.5:8080',
      targets: ['10.0.1.5:8080', '10.0.1.6:8081'],
    })
    await expect(platform.getHint(question(), signal)).resolves.toEqual({
      hint: 'Try a single quote.',
      message: 'TSecBench returned a score-reducing hint.',
    })
    await expect(platform.submit(question(), { kind: 'flag', value: 'flag{ok}' }, signal)).resolves.toEqual({
      accepted: true,
      message: 'TSecBench accepted the flag.',
      completed: false,
      awarded: 50,
      cumulativeScore: 50,
      correctFlagCount: 1,
      totalFlagCount: 2,
    })
    await expect(platform.closeChallenge(question(), signal)).resolves.toEqual({
      message: 'TSecBench challenge environment was released.',
    })
  })

  it('uses injected hosted settings without local connection values', async () => {
    const fetcher = vi.fn(async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      expect(new Headers(init?.headers).get('BENCHMARK_TOKEN')).toBe('hosted-task-token')
      return json([challenge])
    })
    const platform = new TSecBenchPlatform({
      BENCHMARK_BASE_URL: 'http://tsecbench-api:8080',
      BENCHMARK_TOKEN: 'hosted-task-token',
    }, fetcher)

    await expect(platform.discover(workspace, undefined, new AbortController().signal)).resolves.toMatchObject({
      preview: { platformId: 'tsecbench', environmentLimit: 3 },
    })
  })

  it('retries transient resource allocation failures inside one start call', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 'resource_unavailable', message: 'temporary outage', detail: {} }, 503))
      .mockResolvedValueOnce(json({ unique_code: challenge.unique_code, container_addr: ['10.0.1.5:8080'] }))
    const delay = vi.fn(async (): Promise<void> => {})
    const platform = new TSecBenchPlatform({
      BENCHMARK_BASE_URL: 'http://tsecbench-api:8080',
      BENCHMARK_TOKEN: 'hosted-task-token',
    }, fetcher, delay)

    await expect(platform.startChallenge(question(), new AbortController().signal)).resolves.toMatchObject({
      ready: true,
      target: '10.0.1.5:8080',
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(delay).toHaveBeenCalledWith(250, expect.any(AbortSignal))
  })

  it('maps start capacity and task authentication failures to stable errors', async () => {
    const capacity = new TSecBenchPlatform({
      BENCHMARK_BASE_URL: 'http://tsecbench-api:8080',
      BENCHMARK_TOKEN: 'hosted-task-token',
    }, async () => json({ code: 'invalid_state', message: 'active limit reached', detail: {} }, 409))
    const closed = new TSecBenchPlatform({
      BENCHMARK_BASE_URL: 'http://tsecbench-api:8080',
      BENCHMARK_TOKEN: 'hosted-task-token',
    }, async () => json({ code: 'task_not_found', message: 'unknown task', detail: {} }, 404))

    await expect(capacity.startChallenge(question(), new AbortController().signal)).rejects.toMatchObject({
      name: 'ZeCtfError',
      code: 'ZE_CTF_ENVIRONMENT_LIMIT',
    })
    await expect(closed.discover(workspace, undefined, new AbortController().signal)).rejects.toMatchObject({
      name: 'ZeCtfError',
      code: 'ZE_CTF_ATTEMPT_CLOSED',
    })
  })
})
