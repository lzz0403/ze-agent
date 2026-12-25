import { resolve } from 'node:path'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { Ctf2Platform } from '../src/ctf2.ts'
import type { ZePlatformConnection, ZeQuestionState } from '../src/types.ts'
import type { Ctf2Challenge } from '../src/ctf2-protocol.ts'

const competitionId = '11111111-1111-4111-8111-111111111111'
const stageId = '22222222-2222-4222-8222-222222222222'
const challengeId = '33333333-3333-4333-8333-333333333333'
const agentId = '44444444-4444-4444-8444-444444444444'
const fileId = '55555555-5555-4555-8555-555555555555'
const subFlagId = '66666666-6666-4666-8666-666666666666'
const workspace = resolve('ctf2-test-contest')
const connection = { agentToken: 'test-agent-secret', competitionId }
const signal = (): AbortSignal => new AbortController().signal
const challengePath = `/api/open/v1/user/agent/competitions/${competitionId}/stages/${stageId}/challenges/${challengeId}/`

function json(data: unknown): Response { return new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } }) }
function failure(code: string, status = 403): Response { return new Response(JSON.stringify({ success: false, error: { code, key: 'errors.test' } }), { status }) }

function fixture() {
  const detail: Ctf2Challenge = {
    id: challengeId, competition_id: competitionId, stage_id: stageId, name: 'Welcome',
    description: 'Inspect the supplied text.', is_solved: false, points: 100, category: 'misc', difficulty: 'easy',
    has_container: true, submission_type: 'flag', files: [{ file_id: fileId, file_name: 'handout.txt', size: 3 }],
  }
  const competition = { id: competitionId, name: 'Agent Finals', status: 'running', entry: { entered: false },
    stages: [{ id: stageId, name: 'Main', status: 'running', audience: 'agent', max_targets: 2 }] }
  const identity = { agent: { id: agentId, name: 'Ze Agent', status: 'active' }, competition_enabled: true,
    quotas: { max_environments: 1, active_environments: 0 } }
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  let environment: object | undefined
  const route = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input)
    const path = url.pathname
    if (url.hostname === 'files.example.com') return new Response('abc')
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-agent-secret')
    expect(init?.redirect).toBe('error')
    if (path.endsWith('/agent/me/')) return json(identity)
    if (path.endsWith('/agent/competitions/')) return json({ items: [competition], total: 1 })
    if (path.endsWith(`/competitions/${competitionId}/`)) return json(competition)
    if (path.endsWith('/join/')) {
      competition.entry.entered = true
      return json({ competition_id: competitionId, status: 'entered', joined: true })
    }
    if (path.endsWith('/challenges/')) return json({ items: [detail], total: 1 })
    if (path === challengePath) return json(detail)
    if (path.endsWith('/environment/start/')) {
      environment = { status: 'starting', access_ready: false }
      return json(environment)
    }
    if (path.endsWith('/environment/extend/')) {
      environment = { status: 'running', access_ready: true, access_url: 'https://target.example.com', remaining_seconds: 3600 }
      return json(environment)
    }
    if (path.endsWith('/environment/')) {
      if (environment === undefined) return failure('ENVIRONMENT_NOT_FOUND', 404)
      if (init?.method === 'DELETE') { environment = undefined; return json({ removed: true }) }
      return json(environment)
    }
    if (path.endsWith(`/attachments/${fileId}/url/`)) return json({ file_id: fileId, url: 'https://files.example.com/handout?signature=test' })
    if (path.endsWith('/submit/')) {
      detail.is_solved = detail.flag_completion_mode !== 'all'
      detail.solved_sub_flag_count = 1
      return json({ accepted: true, points: 50, submission_id: fileId, attempt: 1 })
    }
    throw new Error(`Unexpected test route ${path}`)
  })
  const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return await route(input, init)
  })
  const wait = vi.fn(async () => { environment = {
    status: 'running', access_ready: true, access_url: 'nc target.example.com 1337',
    access_urls: [{ type: 'tcp', url: 'nc target.example.com 1337', web_url: 'https://target.example.com' }], remaining_seconds: 120,
  } })
  const platform = new Ctf2Platform({ pollIntervalMs: 100 }, fetcher, wait)
  const discover = async (custom: ZePlatformConnection = connection) => await platform.discover(workspace, custom, signal())
  const question = async (): Promise<ZeQuestionState> => {
    const result = await discover()
    const definition = result.manifest.questions[0]!
    return { version: 1, kind: 'ze-question', question: { ...definition, workspace: definition.workspace!, platform: 'ctf2' },
      expertSessionId: 'expert', coordinatorSessionId: 'coordinator', status: 'running', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), flags: [] }
  }
  return { platform, detail, competition, identity, calls, route, fetcher, wait, discover, question,
    setEnvironment: (value: object | undefined) => { environment = value } }
}

describe('CTF² remote competition adapter', () => {
  it('runs discovery and question operations through the native HTTP transport', async () => {
    const f = fixture()
    f.detail.has_container = false
    f.detail.files = []
    f.competition.entry.entered = true
    const requests: string[] = []
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      if (request.headers.authorization !== 'Bearer test-agent-secret') {
        response.writeHead(401)
        response.end(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED' } }))
        return
      }
      const path = request.url?.split('?')[0]
      const data = path?.endsWith('/agent/me/') ? f.identity
        : path?.endsWith(`/competitions/${competitionId}/`) ? f.competition
          : path?.endsWith('/challenges/') ? { total: 1, items: [f.detail] } : f.detail
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ success: true, data }))
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('Fixture did not bind a TCP port')
      const platform = new Ctf2Platform()
      const result = await platform.discover(workspace, { ...connection, baseUrl: `http://127.0.0.1:${address.port}` }, signal())
      const original = await f.question()
      const definition = result.manifest.questions[0]!
      const question: ZeQuestionState = { ...original, question: { ...definition, workspace: definition.workspace!, platform: 'ctf2' } }
      expect(await platform.startChallenge(question, signal())).toMatchObject({ ready: true, containerStatus: 'not-required' })
      expect(await platform.listFiles(question, signal())).toEqual([{ path: 'challenge.md', name: 'challenge.md', contentType: 'text/markdown' }])
      await expect(platform.closeChallenge(question, signal())).resolves.toBeDefined()
      expect(platform.concurrencyLimit(workspace)).toBe(1)
      expect(requests.every(request => request.startsWith('GET '))).toBe(true)
    } finally {
      await new Promise<void>((resolve, reject) => { server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      }) })
    }
  })
  it('declares a manual remote connection and discovers without joining or writing', async () => {
    const f = fixture()
    expect(f.platform.readiness()).toEqual({ configured: false, missingEnvironment: [] })
    expect(f.platform.connectionFields.find(field => field.key === 'agentToken')).toMatchObject({ required: true, secret: true })
    const result = await f.discover()
    expect(result.preview).toMatchObject({ platformId: 'ctf2', title: 'Agent Finals', participant: 'Ze Agent', environmentLimit: 1, totalPoints: 100 })
    expect(f.platform.concurrencyLimit(workspace)).toBe(1)
    expect(result.manifest.questions[0]).toMatchObject({
      remoteId: challengeId, metadata: { agentId, stageId, competitionId, completed: false },
    })
    expect(f.calls.every(call => call.init?.method === 'GET')).toBe(true)
    expect(JSON.stringify(result)).not.toContain('test-agent-secret')
    expect(JSON.stringify(result)).not.toContain('Bearer')
    expect(result.manifest.questions[0]?.description).toMatchSnapshot()
  })

  it('sends the missing start request over HTTP and observes deletion finishing before returning', async () => {
    const f = fixture()
    f.competition.entry.entered = true
    let state = 'none'
    let readsAfterDelete = 0
    const requests: string[] = []
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      const path = request.url?.split('?')[0]
      let data: object
      if (path?.endsWith('/environment/start/')) { state = 'running'; data = { status: state, access_ready: true, access_url: 'http://fixture.invalid' } }
      else if (path?.endsWith('/environment/')) {
        if (request.method === 'DELETE') { state = 'deleting'; data = { removed: true } }
        else {
          if (state === 'deleting' && ++readsAfterDelete > 1) state = 'none'
          data = { status: state, access_ready: false }
        }
      } else data = path?.endsWith('/agent/me/') ? f.identity
        : path?.endsWith(`/competitions/${competitionId}/`) ? f.competition
          : path?.endsWith('/challenges/') ? { total: 1, items: [f.detail] } : f.detail
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ success: true, data }))
    })
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('Fixture has no TCP port')
      const platform = new Ctf2Platform({ pollIntervalMs: 100 }, fetch, async () => {})
      await platform.discover(workspace, { ...connection, baseUrl: `http://127.0.0.1:${address.port}` }, signal())
      const question = await f.question()
      expect(await platform.startChallenge(question, signal())).toMatchObject({ ready: true, target: 'http://fixture.invalid' })
      await platform.closeChallenge(question, signal())
      expect(readsAfterDelete).toBe(2)
      expect(requests.filter(item => item.includes('/environment/start/'))).toEqual([`POST ${challengePath}environment/start/`])
      expect(state).toBe('none')
    } finally {
      await new Promise<void>((done, reject) => { server.close((error) => { if (error === undefined) done(); else reject(error) }) })
    }
  })

  it('auto-selects one running competition and reuses the in-memory binding for refresh', async () => {
    const f = fixture()
    await f.discover({ ...connection, competitionId: '' })
    await f.platform.discover(workspace, undefined, signal())
    expect(f.calls.filter(call => new URL(call.url).pathname.endsWith('/agent/competitions/'))).toHaveLength(1)
  })

  it('requires an explicit choice when multiple competitions are running', async () => {
    const f = fixture()
    f.route.mockImplementationOnce(async () => json(f.identity)).mockImplementationOnce(async () => json({
      total: 2, items: [f.competition, { ...f.competition, id: fileId, name: 'Other Finals' }],
    }))
    await expect(f.discover({ ...connection, competitionId: '' })).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    expect(f.calls.every(call => call.init?.method === 'GET')).toBe(true)
  })

  it('joins once, starts and polls within one tool invocation, then renews and closes', async () => {
    const f = fixture()
    const question = await f.question()
    const ready = await f.platform.startChallenge(question, signal())
    expect(ready).toMatchObject({ ready: true, target: 'nc target.example.com 1337', targets: ['nc target.example.com 1337', 'https://target.example.com'] })
    expect(f.wait).toHaveBeenCalledOnce()
    await f.platform.startChallenge(question, signal())
    expect(f.calls.filter(call => call.url.endsWith('/environment/start/'))).toHaveLength(1)
    expect(f.calls.filter(call => call.url.endsWith('/environment/extend/'))).toHaveLength(1)
    expect(f.calls.filter(call => call.url.endsWith('/join/'))).toHaveLength(1)
    expect((await f.platform.closeChallenge(question, signal())).message).toContain('deletion confirmed')
    await expect(f.platform.closeChallenge(question, signal())).resolves.toBeDefined()
  })

  it('does not start another environment when the account quota is already occupied', async () => {
    const f = fixture()
    const question = await f.question()
    f.identity.quotas.active_environments = 1
    f.setEnvironment({ status: 'none', access_ready: false })
    await expect(f.platform.startChallenge(question, signal())).rejects.toMatchObject({ code: 'ZE_CTF_ENVIRONMENT_LIMIT' })
    expect(f.calls.some(call => call.url.endsWith('/environment/start/'))).toBe(false)
    expect(f.calls.some(call => call.init?.method === 'DELETE')).toBe(false)
    expect(f.wait).not.toHaveBeenCalled()
  })

  it('starts an environment when DAS returns a successful empty allocation instead of a 404', async () => {
    const f = fixture()
    const question = await f.question()
    f.setEnvironment({ status: 'none', access_ready: false, access_urls: [] })
    expect(await f.platform.startChallenge(question, signal())).toMatchObject({ ready: true, target: 'nc target.example.com 1337' })
    expect(f.calls.filter(call => call.url.endsWith('/environment/start/'))).toHaveLength(1)
    expect(f.wait).toHaveBeenCalledOnce()
  })

  it('waits for asynchronous deletion before acknowledging that the scheduling slot can be released', async () => {
    const f = fixture()
    const question = await f.question()
    f.setEnvironment({ status: 'deleting', access_ready: false })
    const route = f.route.getMockImplementation()!
    f.route.mockImplementation(async (input, init) => String(input).endsWith('/environment/') && init?.method === 'DELETE'
      ? json({ removed: true }) : await route(input, init))
    f.wait.mockImplementationOnce(async () => { f.setEnvironment({ status: 'none', access_ready: false }) })
    expect((await f.platform.closeChallenge(question, signal())).message).toContain('deletion confirmed')
    expect(f.wait).toHaveBeenCalledOnce()
    expect(f.calls.filter(call => call.url.endsWith('/environment/') && call.init?.method === 'DELETE')).toHaveLength(1)
  })

  it('retains occupancy until a deleted allocation also disappears from the account quota list', async () => {
    const f = fixture()
    const question = await f.question()
    let held = true
    const route = f.route.getMockImplementation()!
    f.route.mockImplementation(async (input, init) => String(input).endsWith('/agent/me/')
      ? json({ ...f.identity, quotas: { ...f.identity.quotas, active_environments: held ? 1 : 0,
        active_environment_items: held ? [{ challenge_id: challengeId, competition_id: competitionId, stage_id: stageId }] : [] } })
      : await route(input, init))
    f.wait.mockImplementationOnce(async () => { held = false })
    await f.platform.closeChallenge(question, signal())
    expect(f.wait).toHaveBeenCalledOnce()
    expect(held).toBe(false)
  })

  it('joins an attachment-only challenge without allocating an environment', async () => {
    const f = fixture()
    f.detail.has_container = false
    const question = await f.question()
    expect(await f.platform.startChallenge(question, signal())).toMatchObject({ ready: true, containerStatus: 'not-required' })
    expect(f.calls.some(call => call.url.includes('/environment/'))).toBe(false)
  })

  it('downloads signed attachments without forwarding the Agent token and provides a fresh statement', async () => {
    const f = fixture()
    const question = await f.question()
    expect(await f.platform.listFiles(question, signal())).toEqual([
      { path: 'challenge.md', name: 'challenge.md', contentType: 'text/markdown' },
      { path: fileId, name: 'handout.txt', size: 3 },
    ])
    const downloaded = await f.platform.downloadFile(question, fileId, signal())
    expect(new TextDecoder().decode(downloaded.bytes)).toBe('abc')
    const binaryCall = f.calls.find(call => call.url.startsWith('https://files.example.com/'))!
    expect(new Headers(binaryCall.init?.headers).has('Authorization')).toBe(false)
    expect(binaryCall.init?.credentials).toBe('omit')
    expect(new TextDecoder().decode((await f.platform.downloadFile(question, 'challenge.md', signal())).bytes)).toContain('Inspect the supplied text.')
    await expect(f.platform.downloadFile(question, 'not-a-file', signal())).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
  })

  it('waits for personal attachment generation without pretending that files are absent', async () => {
    const f = fixture()
    const question = await f.question()
    f.detail.personal_files_status = 'pending'
    await expect(f.platform.listFiles(question, signal())).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_REQUEST_FAILED' })
  })

  it('enforces the attachment byte limit even when metadata understates its size', async () => {
    const f = fixture()
    const platform = new Ctf2Platform({ maxAttachmentBytes: 2 }, f.fetcher, f.wait)
    f.detail.files![0]!.size = 1
    await platform.discover(workspace, connection, signal())
    await expect(platform.downloadFile(await f.question(), fileId, signal())).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
  })

  it('submits a confirmed flag and reconciles authoritative completion', async () => {
    const f = fixture()
    const question = await f.question()
    await expect(f.platform.submit(question, { kind: 'flag', value: 'flag{fixture}' }, signal())).resolves.toMatchObject({ accepted: true, completed: true })
    const call = f.calls.find(call => call.url.endsWith('/submit/'))!
    expect(call.init?.body).toBe(JSON.stringify({ flag: 'flag{fixture}', confirmation: true }))
    await f.platform.submit(question, { kind: 'flag', value: 'flag{fixture}' }, signal())
    expect(f.calls.filter(call => call.url.endsWith('/submit/'))).toHaveLength(1)
  })

  it('requires the stable sub-flag ID and retains partial suite completion', async () => {
    const f = fixture()
    f.detail.flag_completion_mode = 'all'
    f.detail.total_sub_flag_count = 2
    f.detail.sub_flags = [{ id: subFlagId, index: 1, points: 50, is_solved: false }]
    const question = await f.question()
    await expect(f.platform.submit(question, { kind: 'flag', value: 'answer' }, signal())).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    await expect(f.platform.submit(question, { kind: 'text', value: JSON.stringify({ sub_flag_id: subFlagId, flag: 'answer' }) }, signal()))
      .resolves.toMatchObject({ accepted: true, completed: false, totalFlagCount: 2, correctFlagCount: 1 })
  })

  it('validates participant-specific choice labels and locks before submitting', async () => {
    const f = fixture()
    f.detail.submission_type = 'choice'
    f.detail.choice = { question_type: 'single_choice', options: [{ label: 'B', text: 'Current answer' }], attempts_left: 1, locked: false }
    const question = await f.question()
    await expect(f.platform.submit(question, { kind: 'text', value: '{"choice":["A"]}' }, signal())).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    expect(f.calls.some(call => call.url.endsWith('/submit/'))).toBe(false)
    await expect(f.platform.submit(question, { kind: 'text', value: '{"choice":["B"]}' }, signal())).resolves.toMatchObject({ accepted: true })
    expect(f.calls.find(call => call.url.endsWith('/submit/'))!.init?.body).toBe(JSON.stringify({ choice: ['B'], confirmation: true }))
  })

  it('rejects unsupported or closed challenges instead of queueing unwinnable work', async () => {
    const f = fixture()
    f.detail.submission_type = 'scored_file'
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    f.detail.submission_type = 'flag'
    f.detail.window_state = 'closed'
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
  })

  it('requires competitions to be enabled, validates IDs, and rejects wrong API routes', async () => {
    const f = fixture()
    f.identity.competition_enabled = false
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_UNCONFIGURED' })
    await expect(f.discover({ ...connection, competitionId: 'profile-id' })).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    await expect(f.discover({ ...connection, baseUrl: 'https://user:password@example.com' })).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    await expect(f.platform.discover(workspace, undefined, signal())).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_UNCONFIGURED' })
  })

  it('rejects mismatched identities and refuses to rebind a live workspace to another Agent', async () => {
    const f = fixture()
    const question = await f.question()
    f.identity.agent.id = fileId
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    f.detail.stage_id = fileId
    await expect(f.platform.startChallenge(question, signal())).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_REQUEST_FAILED' })
  })

  it('rejects truncated stage lists and malformed successful responses', async () => {
    const f = fixture()
    f.route.mockImplementationOnce(async () => json(f.identity))
      .mockImplementationOnce(async () => json(f.competition))
      .mockImplementationOnce(async () => json({ total: 2, items: [f.detail] }))
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_REQUEST_FAILED' })
    f.route.mockImplementationOnce(async () => json({}))
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_REQUEST_FAILED' })
  })

  it('contains API failures, does not retry writes, and preserves caller cancellation', async () => {
    const f = fixture()
    f.route.mockImplementationOnce(async () => failure('UNAUTHORIZED', 401))
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_UNCONFIGURED' })
    f.route.mockImplementationOnce(async () => new Response('gateway down', { status: 502 }))
    await expect(f.discover()).rejects.toMatchObject({ code: 'ZE_CTF_PLATFORM_REQUEST_FAILED' })
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(f.platform.discover(workspace, connection, controller.signal)).rejects.toBe(controller.signal.reason)
    f.route.mockImplementationOnce(async () => failure('RATE_LIMITED', 429))
    await expect(f.discover()).rejects.toThrow('Retry-After')
  })
})
