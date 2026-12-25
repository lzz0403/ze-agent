/** Test-only platform mounted by a real dsh profile; no external targets are contacted. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-ctf'
import { schedulerStateSchema } from '../../src/review-state.ts'

export const inject = ['zeCtf']
export interface Config { root: string }

export async function apply(ctx: Context, config: Config): Promise<void> {
  const events: Array<{ event: string; question: string; decision?: string }> = []
  const record = async (event: string, question: string, decision?: string): Promise<void> => {
    events.push({ event, question, ...decision === undefined ? {} : { decision } })
    await writeFile(join(config.root, 'platform-events.json'), JSON.stringify(events))
  }
  ctx.zeCtf.registerPlatform({
    id: 'review-fixture', name: 'Review fixture', submissionKinds: ['flag'],
    readiness: () => ({ configured: true, missingEnvironment: [] }),
    startChallenge: async (q) => {
      await record('start', q.question.id)
      return { ready: true, containerStatus: 'running', message: 'Local fixture ready', target: 'http://fixture.invalid' }
    },
    closeChallenge: async (q) => {
      const state = schedulerStateSchema.parse(JSON.parse(await readFile(join(config.root, '.ze-scheduler.json'), 'utf8')))
      const row = state.questions.find(item => item.id === q.question.id)
      if (q.question.id === 'long' && row?.review?.decision?.action !== 'pause') {
        throw new Error('Fixture target was closed before an explicit pause decision')
      }
      await record('close', q.question.id, row?.review?.decision?.action)
      return { message: 'Fixture released' }
    },
    submit: async (_q, submission) => ({ accepted: submission.value === 'fixture-confirmed', completed: submission.value === 'fixture-confirmed', message: 'Fixture judged' }),
  })
  for (const id of ['long', 'quick']) {
    await mkdir(join(config.root, id), { recursive: true })
    await writeFile(join(config.root, id, 'evidence.txt'), 'Verified fixture milestone; no real target or secret is involved.')
  }
  const calls = new Map<string, string>()
  let reported = false
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'tool/call') calls.set(event.data.callId, event.data.name)
    if (event.type !== 'tool/result') return
    const message = event.data.message
    if (message === undefined || message.isError === true || reported || calls.get(message.toolCallId) !== 'report_progress') return
    reported = true
    void ctx.zeCtf.remoteReadScheduler({ workspace: config.root })
      .then(settings => ctx.zeCtf.remoteSaveScheduler({ ...settings, policy: { ...settings.policy, phaseMs: 1_000 } }))
      .catch((error: unknown) => { ctx.logger.error(error) })
  }, { global: true })
  await ctx.zeCtf.remoteStartContest({ workspace: config.root, source: { kind: 'inline', manifest: {
    contest: { id: 'review-runtime', title: 'Review runtime fixture' }, platform: 'review-fixture',
    questions: ['long', 'quick'].map(id => ({ id, title: `Fixture ${id}`, description: `Local ${id} fixture`,
      workspace: join(config.root, id), metadata: { difficulty: id === 'long' ? 'easy' : 'medium', environmentLimit: 1 } })),
  } } })
}
