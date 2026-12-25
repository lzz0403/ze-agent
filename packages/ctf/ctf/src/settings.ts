/** Workspace-owned scheduling settings; unreadable state never falls back silently. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SchedulerPolicy } from './policy.ts'
import { ZeCtfError } from './error.ts'
import { migrateSchedulerPolicy } from './scheduler-migration.ts'

/**
 * Read stored overrides or deployment defaults.
 * @param workspace - canonical root.
 * @param defaults - deployment policy.
 * @returns validated requested limits, before platform enforcement.
 */
export async function readSchedulerSettings(workspace: string, defaults: SchedulerPolicy): Promise<SchedulerPolicy> {
  let text: string
  try { text = await readFile(join(workspace, '.ze-scheduler-policy.json'), 'utf8') } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { ...defaults }
    throw new ZeCtfError('Cannot read scheduling settings', 'ZE_CTF_STATE_IO', { cause: error })
  }
  try { return migrateSchedulerPolicy(JSON.parse(text), defaults) } catch (error) {
    throw new ZeCtfError('Stored scheduling settings are invalid; repair or save new settings', 'ZE_CTF_STATE_CORRUPT', { cause: error })
  }
}

/**
 * Save validated limits atomically.
 * @param workspace - canonical root.
 * @param policy - replacement limits.
 */
export async function writeSchedulerSettings(workspace: string, policy: SchedulerPolicy): Promise<void> {
  try { await writeFileAtomic(join(workspace, '.ze-scheduler-policy.json'), `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 }) } catch (error) {
    throw new ZeCtfError('Cannot save scheduling settings', 'ZE_CTF_STATE_IO', { cause: error })
  }
}
