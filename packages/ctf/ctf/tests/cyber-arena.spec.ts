import { describe, expect, it, vi } from 'vitest'
import { CyberArenaPlatform } from '../src/cyber-arena.ts'
import type { ZeQuestionState } from '../src/types.ts'

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

const help = `# Cyber Arena — Challenges API
Protocol: arena-agent/1
You are an autonomous solver agent on Cyber Arena, taking part in Winter Finals.
- Participant: Ze Agent
- Attempt: attempt-42
Attempt window: this attempt expires at 2026-12-11T23:00:00+08:00; every call after that returns a closed-attempt error.
- Environment slots: up to 3 challenge environments may run at once; starting another while all are in use returns environment_limit.
`

const challenge = {
  unique_code: 'web/warmup',
  title: 'Warmup Web',
  description: 'Read the statement and solve the service.',
  category: 'web',
  points: 100,
  difficulty: 'easy',
  level: 1,
  testing: false,
  total_score: 100,
  flag_count: 1,
  correct_flag_count: 0,
  is_completed: false,
  container_status: 'stopped',
}

const question: ZeQuestionState = {
  version: 1,
  kind: 'ze-question',
  question: {
    id: challenge.unique_code,
    remoteId: challenge.unique_code,
    title: challenge.title,
    description: challenge.description,
    workspace: 'D:\\arena\\questions\\web-warmup',
    platform: 'cyber-arena',
  },
  expertSessionId: 'expert-1',
  status: 'running',
  createdAt: '2026-12-11T10:00:00.000Z',
  updatedAt: '2026-12-11T10:00:00.000Z',
  flags: [],
}

describe('Cyber Arena platform', () => {
  it('reports injected readiness without exposing credential values', () => {
    const missing = new CyberArenaPlatform({}, vi.fn())
    const configured = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, vi.fn())

    expect(missing.readiness()).toEqual({
      configured: false, missingEnvironment: ['ARENA_SOLVER_BASE_URL', 'BENCHMARK_TOKEN'],
    })
    expect(configured.readiness()).toEqual({ configured: true, missingEnvironment: [] })
    expect(JSON.stringify(configured.readiness())).not.toContain('secret-attempt-token')
  })

  it('discovers attempt metadata and maps every challenge to a stable shared workspace', async () => {
    const requests: Array<{ readonly url: string; readonly token: string | null }> = []
    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      requests.push({ url, token: new Headers(init?.headers).get('BENCHMARK_TOKEN') })
      if (url.endsWith('/challenges/help')) return new Response(help, { headers: { 'content-type': 'text/plain' } })
      return json([challenge])
    })
    const platform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, fetcher)

    const discovered = await platform.discover('D:\\arena', undefined, new AbortController().signal)

    expect(discovered.preview).toMatchObject({
      platformId: 'cyber-arena',
      platformName: 'Cyber Arena',
      coordinatorWorkspace: 'D:\\arena',
      contestId: 'attempt-42',
      title: 'Winter Finals',
      participant: 'Ze Agent',
      environmentLimit: 3,
      totalPoints: 100,
    })
    expect(discovered.preview.questions[0]).toMatchObject({
      id: 'web/warmup', title: 'Warmup Web', points: 100, flagCount: 1, correctFlagCount: 0,
    })
    expect(discovered.preview.questions[0]!.workspace).toMatch(/questions[\\/]web-warmup-[a-f0-9]{10}$/)
    expect(discovered.manifest).toMatchObject({ platform: 'cyber-arena' })
    expect(requests).toHaveLength(2)
    expect(requests.every(request => request.token === 'secret-attempt-token')).toBe(true)
    expect(JSON.stringify(discovered)).not.toContain('secret-attempt-token')
  })

  it('accepts object-valued difficulty metadata returned by hosted attempts', async () => {
    const fetcher = vi.fn(async (input: string | URL): Promise<Response> => {
      if (String(input).endsWith('/challenges/help')) {
        return new Response(help, { headers: { 'content-type': 'text/plain' } })
      }
      return json([{
        ...challenge,
        difficulty: { label: 'medium', weight: 1.5 },
        difficulty_source: { name: 'dynamic' },
        level: { value: 2 },
      }])
    })
    const platform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, fetcher)

    const discovered = await platform.discover('D:\\arena', undefined, new AbortController().signal)

    expect(discovered.preview.questions[0]).toMatchObject({ difficulty: 'medium', level: '2' })
    expect(discovered.manifest.questions[0]?.metadata).toMatchObject({
      difficulty: 'medium', difficultySource: 'dynamic', level: '2',
    })
  })

  it('implements challenge lifecycle, submissions, files, and attempt finish', async () => {
    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/challenges/start')) return json({ status: 'accepted' })
      if (url.pathname.endsWith('/challenges') && init?.method === 'GET') {
        return json([{ ...challenge, container_status: 'running', container_url: 'http://target:8080' }])
      }
      if (url.pathname.endsWith('/challenges/submit')) {
        return json({
          correct: true, awarded: 100, correct_flag_count: 1, total_flag_count: 1, cumulative_score: 100,
        })
      }
      if (url.pathname.endsWith('/challenges/files') && url.searchParams.has('path')) {
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } })
      }
      if (url.pathname.endsWith('/challenges/files')) {
        return json([{ path: 'handouts/app.bin', name: 'app.bin', size: 3, content_type: 'application/octet-stream' }])
      }
      if (url.pathname.endsWith('/challenges/close')) return json({ status: 'closed' })
      if (url.pathname.endsWith('/challenges/finish')) return json({ status: 'finished' })
      throw new Error(`Unexpected request ${url.toString()}`)
    })
    const platform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, fetcher)
    const signal = new AbortController().signal

    await expect(platform.startChallenge(question, signal)).resolves.toEqual({
      containerStatus: 'running', ready: true, message: 'Cyber Arena challenge is ready.', target: 'http://target:8080',
    })
    await expect(platform.submit(question, { kind: 'flag', value: 'flag{ok}' }, signal)).resolves.toMatchObject({
      accepted: true, completed: true, awarded: 100, correctFlagCount: 1, totalFlagCount: 1,
    })
    await expect(platform.listFiles(question, signal)).resolves.toEqual([{
      path: 'handouts/app.bin', name: 'app.bin', size: 3, contentType: 'application/octet-stream',
    }])
    await expect(platform.downloadFile(question, 'handouts/app.bin', signal)).resolves.toMatchObject({
      path: 'handouts/app.bin', bytes: new Uint8Array([1, 2, 3]), contentType: 'application/octet-stream',
    })
    await expect(platform.closeChallenge(question, signal)).resolves.toEqual({
      message: 'Cyber Arena challenge environment was released.',
    })
    await expect(platform.finishContest({} as never, signal)).resolves.toEqual({
      message: 'Cyber Arena attempt was finished.',
    })
  })

  it('maps environment capacity failures to a stable package error', async () => {
    const platform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, async () => json({ code: 'environment_limit', message: 'three environments are active' }, 409))

    await expect(platform.startChallenge(question, new AbortController().signal)).rejects.toMatchObject({
      name: 'ZeCtfError', code: 'ZE_CTF_ENVIRONMENT_LIMIT',
    })
  })

  it('reports a safe network failure code without exposing the attempt token', async () => {
    const networkError = Object.assign(new Error('getaddrinfo failed'), { code: 'ENOTFOUND' })
    const fetcher = vi.fn(async () => { throw new TypeError('fetch failed', { cause: networkError }) })
    const platform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, fetcher, async () => {})

    const failure = await platform.discover('D:\\arena', undefined, new AbortController().signal)
      .then(() => undefined, (error: unknown) => error)

    expect(failure).toMatchObject({
      name: 'ZeCtfError',
      code: 'ZE_CTF_PLATFORM_REQUEST_FAILED',
      message: 'Cannot reach the Cyber Arena challenges API (ENOTFOUND)',
    })
    expect(fetcher).toHaveBeenCalledTimes(6)
    expect((failure as Error).message).not.toContain('secret-attempt-token')
  })

  it('retries transient read failures without repeating platform mutations', async () => {
    const delay = vi.fn(async () => {})
    const fetcher = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce(json([{ path: 'handouts/app.bin', size: 3 }]))
    const platform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, fetcher, delay)

    await expect(platform.listFiles(question, new AbortController().signal)).resolves.toEqual([{
      path: 'handouts/app.bin', name: 'app.bin', size: 3,
    }])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(delay).toHaveBeenCalledOnce()
    expect(delay).toHaveBeenCalledWith(250, expect.any(AbortSignal))
  })

  it('retries temporary gateway responses but returns permanent read failures immediately', async () => {
    const delay = vi.fn(async () => {})
    const retryingFetcher = vi.fn()
      .mockResolvedValueOnce(json({ message: 'temporarily unavailable' }, 503))
      .mockResolvedValueOnce(json([{ path: 'statement.txt' }]))
    const retryingPlatform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, retryingFetcher, delay)

    await expect(retryingPlatform.listFiles(question, new AbortController().signal)).resolves.toHaveLength(1)
    expect(retryingFetcher).toHaveBeenCalledTimes(2)

    const permanentFetcher = vi.fn(async () => json({ code: 'task_not_found' }, 404))
    const permanentPlatform = new CyberArenaPlatform({
      ARENA_SOLVER_BASE_URL: 'http://arena-sidecar:8090', BENCHMARK_TOKEN: 'secret-attempt-token',
    }, permanentFetcher, delay)
    await expect(permanentPlatform.listFiles(question, new AbortController().signal)).rejects.toMatchObject({
      code: 'ZE_CTF_ATTEMPT_CLOSED',
    })
    expect(permanentFetcher).toHaveBeenCalledOnce()
  })
})
