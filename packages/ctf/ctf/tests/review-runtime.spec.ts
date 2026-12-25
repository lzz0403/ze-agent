import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { expect, it } from 'vitest'
import { schedulerStateSchema } from '../src/review-state.ts'
import { schedulerPolicySchema } from '../src/policy.ts'

const requestSchema = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown().optional(),
  name: z.string().optional(), tool_calls: z.array(z.object({ function: z.object({ name: z.string() }) })).optional() })),
tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional() })
const root = fileURLToPath(new URL('../../../..', import.meta.url))

// Own deadline leaves time for subprocess exit and socket cleanup within the outer case budget.
it('runs real native experts through time review, continuation, evidence inspection, pause and queue handoff', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'ze-review-runtime-'))
  const workspace = join(temp, 'contest')
  const home = join(temp, 'home')
  const profile = join(home, 'profiles', 'review-fixture')
  const reviews = new Set<string>()
  const requests: string[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const serverErrors: unknown[] = []
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) {
        const data: unknown = chunk
        if (!Buffer.isBuffer(data)) throw new Error('Expected request bytes')
        chunks.push(Buffer.from(data))
      }
      const body = requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString()))
      const text = body.messages.filter(message => message.role === 'user').map((message) => {
        if (typeof message.content === 'string') return message.content
        const parts = z.array(z.object({ text: z.string().optional() })).parse(message.content)
        return parts.map(part => part.text ?? '').join('\n')
      }).join('\n')
      const last = body.messages.at(-1)
      const calls = body.messages.flatMap(message => message.tool_calls ?? [])
      let tool: { name: string; args: object } | undefined
      let hold = false
      const coordinator = body.tools?.some(entry => entry.function.name === 'decide_question_review') === true
      if (coordinator && text.includes('<review-data>')) {
        const start = text.lastIndexOf('<review-data>') + '<review-data>'.length
        const data = z.object({ questionId: z.string(), reviewId: z.string() }).parse(JSON.parse(text.slice(start, text.indexOf('</review-data>', start))))
        if (last?.role !== 'tool') {
          tool = { name: 'inspect_review_evidence', args: { ...data, path: 'evidence.txt' } }
        } else if (calls.at(-1)?.function.name === 'inspect_review_evidence') {
          reviews.add(data.reviewId)
          tool = { name: 'decide_question_review', args: { ...data, action: reviews.size === 1 ? 'continue' : 'pause',
            reason: reviews.size === 1 ? 'Verified fixture milestone supports one more phase' : 'Further work is long; use the next question',
            nextStep: 'Preserve the verified evidence and continue the queue', evidence: ['evidence.txt'] } }
        }
      } else if (!coordinator && text.includes('Fixture long')) {
        if (!calls.some(call => call.function.name === 'start_challenge')) tool = { name: 'start_challenge', args: {} }
        else if (!calls.some(call => call.function.name === 'report_progress')) tool = { name: 'report_progress', args: {
          summary: 'Verified fixture milestone, next check remains', nextStep: 'Verify the final fixture condition; about one phase', evidence: ['evidence.txt'] } }
        else hold = true
      } else if (!coordinator && text.includes('Fixture quick') && last?.role !== 'tool') {
        tool = { name: 'submit_flag', args: { flag: 'fixture-confirmed' } }
      }
      requests.push(coordinator ? tool?.name ?? 'coordinator-text' : tool?.name ?? 'expert-text')
      const finish = (): void => {
        const delta = tool === undefined ? { role: 'assistant', content: 'Fixture interval finished.' }
          : { role: 'assistant', tool_calls: [{ index: 0, id: `fixture-${requests.length}`, type: 'function',
            function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
        const chunk = { id: `fixture-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
          choices: [{ index: 0, delta, finish_reason: tool === undefined ? 'stop' : 'tool_calls' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      }
      if (hold) {
        const timer = setTimeout(() => { timers.delete(timer); finish() }, 15_000)
        timers.add(timer)
        response.on('close', () => { clearTimeout(timer); timers.delete(timer) })
      } else finish()
    } catch (error) {
      serverErrors.push(error)
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Fixture request failed' } }))
    }
  }
  const server = createServer((request, response) => { void handle(request, response) })
  let child: ReturnType<typeof spawn> | undefined
  let output = ''
  try {
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Fixture listener has no TCP port')
    await mkdir(profile, { recursive: true })
    await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'review-runtime-fixture', private: true, type: 'module',
      dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-ze-ctf'] } } }))
    const probe = pathToFileURL(resolve(root, 'packages/ctf/ctf/tests/fixtures/review-probe.ts')).href
    await writeFile(join(profile, 'cordis.patch.yml'), `- insert:\n    - id: review-runtime-probe\n      name: ${JSON.stringify(probe)}\n      config:\n        root: ${JSON.stringify(workspace)}\n`)
    child = spawn(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'review-fixture', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
        DSH_HOME: home, MODEL_PROVIDER: 'deepseek', MODEL_ID: 'deepseek-flash', MODEL_API_KEY: 'fixture-only-key',
        MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1`, ZE_CTF_AUTO_START_PLATFORM: '', ZE_CTF_AUTO_START_WORKSPACE: '',
        ZE_CTF_CONCURRENCY: '3', ZE_CTF_PHASE_SECONDS: '300', ZE_CTF_REVIEW_COOLDOWN_SECONDS: '1',
        ZE_CTF_REVIEW_TIMEOUT_SECONDS: '10', ZE_CTF_REVIEW_RETRIES: '0', ZE_CTF_RUNTIME_LOGS: '1',
        ZE_CTF_MAX_QUESTION_CALLS: '0', ZE_CTF_MAX_CONTEST_CALLS: '0', ZE_CTF_COORDINATOR_CALLS: '0', ZE_CTF_MAX_QUESTION_SECONDS: '0' },
    })
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    const deadline = Date.now() + 90_000
    let finished = false
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Profile exited early: ${output}`)
      try {
        const state = schedulerStateSchema.parse(JSON.parse(await readFile(join(workspace, '.ze-scheduler.json'), 'utf8')))
        const long = state.questions.find(q => q.id === 'long')
        const quick = state.questions.find(q => q.id === 'quick')
        if (long?.status === 'review_failed') throw new Error(`Coordinator review failed: ${long.review?.error}\n${output}`)
        if (long?.status === 'paused' && quick?.status === 'completed') {
          expect(long.generation).toBe(1)
          expect(long.extensions).toBeGreaterThanOrEqual(1)
          expect(long.lastDecision?.action).toBe('pause')
          expect(requests.filter(name => name === 'decide_question_review')).toHaveLength(2)
          const events = z.array(z.object({ event: z.string(), question: z.string(), decision: z.string().optional() }))
            .parse(JSON.parse(await readFile(join(workspace, 'platform-events.json'), 'utf8')))
          expect(events).toContainEqual({ event: 'close', question: 'long', decision: 'pause' })
          expect(events).toContainEqual({ event: 'start', question: 'long' })
          expect(events.findIndex(event => event.event === 'close' && event.question === 'quick'))
            .toBeGreaterThan(events.findIndex(event => event.event === 'close' && event.question === 'long'))
          expect(requests).toContain('inspect_review_evidence')
          const visible = z.object({ global: z.object({ archivedSessionIds: z.array(z.string()) }) })
            .parse(JSON.parse(await readFile(join(home, 'storages', 'workspace.json'), 'utf8')))
          expect(visible.global.archivedSessionIds).not.toContain(quick.root)
          const match = /dsh web:\s+(http:\/\/[^\s]+)/.exec(output)
          if (match?.[1] === undefined) throw new Error('Native Web URL is missing')
          const url = new URL(match[1])
          const bootstrap = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
          const cookie = bootstrap.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
          const response = await fetch(new URL('/api/session/events', url), {
            method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ type: 'client-request', rpcId: 'completed-history', method: 'session/events',
              payload: { args: { request: { address: { kind: 'session', sessionId: quick.root }, maxMessages: 50 } } } }),
          })
          expect(response.status).toBe(200)
          const history = z.object({ result: z.object({ ok: z.literal(true), value: z.object({
            records: z.array(z.object({ event: z.object({ type: z.string() }) })),
          }) }) }).parse(await response.json())
          expect(history.result.value.records.some(record => record.event.type === 'assistant/message')).toBe(true)
          const listing = await fetch(new URL('/api/zeCtf/listContests', url), {
            method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ type: 'client-request', rpcId: 'contest-list', method: 'zeCtf/listContests', payload: { args: {} } }),
          })
          expect(listing.status).toBe(200)
          const contests = z.object({ result: z.object({ ok: z.literal(true), value: z.array(z.object({
            workspace: z.string(), title: z.string(), platformId: z.string(), questionCount: z.number(), completedCount: z.number(),
          })) }) }).parse(await listing.json())
          expect(contests.result.value).toEqual([expect.objectContaining({ workspace, title: 'Review runtime fixture',
            platformId: 'review-fixture', questionCount: 2, completedCount: 1 })])
          const settingsSchema = z.object({ result: z.object({ ok: z.literal(true), value: z.object({
            workspace: z.string(), policy: schedulerPolicySchema, effectiveConcurrency: z.number(), platformConcurrencyLimit: z.number(),
          }) }) })
          const settingsCall = async (method: string, request: object) => {
            const result = await fetch(new URL(`/api/zeCtf/${method}`, url), {
              method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'Content-Type': 'application/json', Cookie: cookie },
              body: JSON.stringify({ type: 'client-request', rpcId: method, method: `zeCtf/${method}`, payload: { args: { request } } }),
            })
            return settingsSchema.parse(await result.json()).result.value
          }
          const settings = await settingsCall('readScheduler', { workspace })
          expect(settings.policy.concurrency).toBe(3)
          expect(settings.effectiveConcurrency).toBe(1)
          const saved = await settingsCall('saveScheduler', { workspace, policy: { ...settings.policy, concurrency: 5 } })
          expect(saved.policy.concurrency).toBe(5)
          expect(saved.effectiveConcurrency).toBe(1)
          expect((await settingsCall('readScheduler', { workspace })).policy.concurrency).toBe(5)
          const retainedPolicy = schedulerPolicySchema.parse(JSON.parse(await readFile(join(workspace, '.ze-scheduler-policy.json'), 'utf8')))
          expect(retainedPolicy.concurrency).toBe(5)
          finished = true; break
        }
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      }
      await delay(50)
    }
    if (!finished) throw new Error(`Profile did not finish its review handoff: ${output}\nRequests: ${requests.join(', ')}`)
    expect(serverErrors).toEqual([])
  } finally {
    if (child !== undefined && child.exitCode === null) {
      const exited = once(child, 'exit'); child.kill(); await exited
    }
    for (const timer of timers) clearTimeout(timer)
    server.closeAllConnections()
    await new Promise<void>((done) => { server.close(() => { done() }) })
    await rm(temp, { recursive: true, force: true })
  }
}, 120_000)
