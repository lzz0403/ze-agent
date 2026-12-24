/** Atomic workspace state persistence for Ze CTF orchestration. */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type { ZodType } from 'zod'
import { ZeCtfError } from './error.ts'
import { contestManifestSchema, contestStateSchema, questionStateSchema } from './schemas.ts'
import type { ZeContestManifest, ZeContestState, ZeQuestionState } from './types.ts'

/** Question-state filename visible in the native DSH Files panel. */
export const ZE_QUESTION_STATE_FILE = '.ze-question.json'

/** Contest-state filename visible in the native DSH Files panel. */
export const ZE_CONTEST_STATE_FILE = '.ze-contest.json'

/** UI-owned contest manifest retained in the coordinator workspace. */
export const ZE_CONTEST_MANIFEST_FILE = '.ze-contest-manifest.json'

/**
 * Resolve the question state file for a workspace root.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @returns Absolute workspace state path.
 */
export function questionStatePath(workspace: string): string {
  return join(workspace, ZE_QUESTION_STATE_FILE)
}

/**
 * Resolve the contest state file for a coordinator workspace root.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @returns Absolute workspace state path.
 */
export function contestStatePath(workspace: string): string {
  return join(workspace, ZE_CONTEST_STATE_FILE)
}

/**
 * Resolve the UI-owned contest manifest file for a coordinator workspace.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @returns Absolute workspace state path.
 */
export function contestManifestPath(workspace: string): string {
  return join(workspace, ZE_CONTEST_MANIFEST_FILE)
}

/** Read and validate one required JSON file. */
async function readState<T>(filename: string, schema: ZodType<T>, label: string): Promise<T> {
  let text: string
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new ZeCtfError(
      code === 'ENOENT' ? `${label} does not exist at ${filename}` : `Cannot read ${label} at ${filename}`,
      code === 'ENOENT' ? 'ZE_CTF_ROLE_REQUIRED' : 'ZE_CTF_STATE_IO',
      { cause: error },
    )
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new ZeCtfError(`${label} at ${filename} is not valid JSON`, 'ZE_CTF_STATE_CORRUPT', { cause: error })
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ZeCtfError(`${label} at ${filename} is invalid: ${parsed.error.message}`, 'ZE_CTF_STATE_CORRUPT')
  }
  return parsed.data
}

/**
 * Read a question workspace's required state.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @returns Validated result of the workspace or platform operation.
 */
export function readQuestionState(workspace: string): Promise<ZeQuestionState> {
  return readState(questionStatePath(workspace), questionStateSchema, 'Ze question state')
}

/**
 * Read a contest coordinator's required state.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @returns Validated result of the workspace or platform operation.
 */
export function readContestState(workspace: string): Promise<ZeContestState> {
  return readState(contestStatePath(workspace), contestStateSchema, 'Ze contest state')
}

/**
 * Read a question state when it exists, preserving non-missing failures.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @returns Validated result of the workspace or platform operation.
 */
export async function maybeReadQuestionState(workspace: string): Promise<ZeQuestionState | undefined> {
  try {
    return await readQuestionState(workspace)
  } catch (error) {
    if (error instanceof ZeCtfError && error.code === 'ZE_CTF_ROLE_REQUIRED') return undefined
    throw error
  }
}

/**
 * Read a contest state when it exists, preserving non-missing failures.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @returns Validated result of the workspace or platform operation.
 */
export async function maybeReadContestState(workspace: string): Promise<ZeContestState | undefined> {
  try {
    return await readContestState(workspace)
  } catch (error) {
    if (error instanceof ZeCtfError && error.code === 'ZE_CTF_ROLE_REQUIRED') return undefined
    throw error
  }
}

/** Atomically replace one complete state record. */
async function writeState(filename: string, value: unknown): Promise<void> {
  try {
    await writeFileAtomic(filename, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  } catch (error) {
    throw new ZeCtfError(`Cannot write Ze state at ${filename}`, 'ZE_CTF_STATE_IO', { cause: error })
  }
}

/**
 * Atomically initialize or replace a question state.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @param state - Retained question or contest state.
 */
export function writeQuestionState(workspace: string, state: ZeQuestionState): Promise<void> {
  return writeState(questionStatePath(workspace), questionStateSchema.parse(state))
}

/**
 * Atomically initialize or replace a contest state.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @param state - Retained question or contest state.
 */
export function writeContestState(workspace: string, state: ZeContestState): Promise<void> {
  return writeState(contestStatePath(workspace), contestStateSchema.parse(state))
}

/**
 * Persist one page-authored manifest and return its canonical workspace path.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @param manifest - Input manifest for this operation.
 * @returns Path of the atomically persisted file.
 */
export async function writeContestManifest(workspace: string, manifest: ZeContestManifest): Promise<string> {
  const filename = contestManifestPath(workspace)
  await writeState(filename, contestManifestSchema.parse(manifest))
  return filename
}

/**
 * Serialize and commit one question read-modify-write cycle.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @param update - Mutation applied under the workspace state lock.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
export async function updateQuestionState(
  workspace: string,
  update: (current: ZeQuestionState) => ZeQuestionState,
  signal?: AbortSignal,
): Promise<ZeQuestionState> {
  const filename = questionStatePath(workspace)
  return await withFileLock(filename, async () => {
    const next = questionStateSchema.parse(update(await readQuestionState(workspace)))
    await writeState(filename, next)
    return next
  }, signal === undefined ? undefined : { signal })
}

/**
 * Serialize and commit one contest read-modify-write cycle.
 * @param workspace - Absolute root owning the retained contest or question files.
 * @param update - Mutation applied under the workspace state lock.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
export async function updateContestState(
  workspace: string,
  update: (current: ZeContestState) => ZeContestState,
  signal?: AbortSignal,
): Promise<ZeContestState> {
  const filename = contestStatePath(workspace)
  return await withFileLock(filename, async () => {
    const next = contestStateSchema.parse(update(await readContestState(workspace)))
    await writeState(filename, next)
    return next
  }, signal === undefined ? undefined : { signal })
}
