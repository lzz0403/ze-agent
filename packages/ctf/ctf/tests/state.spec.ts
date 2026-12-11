import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  contestManifestPath,
  questionStatePath,
  readQuestionState,
  updateQuestionState,
  writeContestManifest,
  writeQuestionState,
} from '../src/state.ts'
import type { ZeContestManifest, ZeQuestionState } from '../src/types.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<{ root: string; state: ZeQuestionState }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ze-ctf-'))
  roots.push(root)
  const now = new Date().toISOString()
  return {
    root,
    state: {
      version: 1,
      kind: 'ze-question',
      question: {
        id: 'web-100',
        title: 'Example',
        description: 'Solve the example challenge.',
        workspace: root,
        platform: 'manifest',
      },
      expertSessionId: 'session-1',
      status: 'running',
      createdAt: now,
      updatedAt: now,
      flags: [],
    },
  }
}

describe('Ze question state', () => {
  it('round-trips one complete atomically replaced record', async () => {
    const { root, state } = await fixture()
    await writeQuestionState(root, state)

    expect(await readQuestionState(root)).toEqual(state)
    expect(JSON.parse(await readFile(questionStatePath(root), 'utf8'))).toEqual(state)
  })

  it('serializes concurrent writers without losing either submission', async () => {
    const { root, state } = await fixture()
    await writeQuestionState(root, state)
    const append = (flag: string) => updateQuestionState(root, current => ({
      ...current,
      updatedAt: new Date().toISOString(),
      flags: [...current.flags, {
        flag,
        submittedAt: new Date().toISOString(),
        accepted: true,
        message: 'recorded',
      }],
    }))

    await Promise.all([append('flag{one}'), append('flag{two}')])

    expect((await readQuestionState(root)).flags.map(item => item.flag).sort())
      .toEqual(['flag{one}', 'flag{two}'])
  })

  it('reports corrupt state with a stable machine code', async () => {
    const { root } = await fixture()
    await writeFile(questionStatePath(root), '{broken', 'utf8')

    await expect(readQuestionState(root)).rejects.toMatchObject({
      name: 'ZeCtfError',
      code: 'ZE_CTF_STATE_CORRUPT',
    })
  })
})

describe('Ze contest manifest', () => {
  it('persists page-authored configuration in the coordinator workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ze-contest-'))
    roots.push(root)
    const manifest: ZeContestManifest = {
      contest: { id: 'finals', title: 'Finals' },
      questions: [{
        id: 'web-100',
        title: 'Example',
        description: 'Solve the example challenge.',
        workspace: 'questions/web-100',
      }],
    }

    expect(await writeContestManifest(root, manifest)).toBe(contestManifestPath(root))
    expect(JSON.parse(await readFile(contestManifestPath(root), 'utf8'))).toEqual(manifest)
  })
})
