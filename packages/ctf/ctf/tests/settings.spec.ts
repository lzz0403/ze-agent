import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { schedulerPolicySchema } from '../src/policy.ts'
import { readSchedulerSettings, writeSchedulerSettings } from '../src/settings.ts'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

describe('workspace scheduling settings', () => {
  it('uses deployment defaults until saved, and reloads overrides independently per workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ze-policy-'))
    roots.push(root)
    const defaults = schedulerPolicySchema.parse({ concurrency: 2 })
    const initial = await readSchedulerSettings(root, defaults)
    initial.concurrency = 9
    expect(defaults.concurrency).toBe(2)
    await writeSchedulerSettings(root, { ...defaults, concurrency: 4, circuitMs: 900000 })
    expect(await readSchedulerSettings(root, defaults)).toMatchObject({ concurrency: 4, circuitMs: 900000 })
    expect(await readSchedulerSettings(join(root, 'other'), defaults)).toEqual(defaults)
  })

  it('refuses corrupt overrides instead of resetting to defaults', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ze-policy-'))
    roots.push(root)
    await writeFile(join(root, '.ze-scheduler-policy.json'), '{broken')
    await expect(readSchedulerSettings(root, schedulerPolicySchema.parse({}))).rejects.toMatchObject({ code: 'ZE_CTF_STATE_CORRUPT' })
  })
})
