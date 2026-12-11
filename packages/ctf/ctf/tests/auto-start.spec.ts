import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveAutoStart } from '../src/index.ts'

describe('Ze CTF automatic contest startup', () => {
  it('stays disabled when no platform or workspace is configured', () => {
    expect(resolveAutoStart({})).toBeUndefined()
  })

  it('creates one platform start request from a complete pair', () => {
    const workspace = resolve('fixture-contest')
    expect(resolveAutoStart({
      autoStartPlatform: ' cyber-arena ',
      autoStartWorkspace: workspace,
      autoStartRequired: true,
      autoStartTimeoutMs: 45_000,
    })).toEqual({
      request: {
        workspace,
        source: { kind: 'platform', platformId: 'cyber-arena' },
      },
      required: true,
      timeoutMs: 45_000,
    })
  })

  it('rejects incomplete and relative startup configuration', () => {
    expect(() => resolveAutoStart({ autoStartPlatform: 'cyber-arena' }))
      .toThrow('must be configured together')
    expect(() => resolveAutoStart({
      autoStartPlatform: 'cyber-arena',
      autoStartWorkspace: 'relative/contest',
    })).toThrow('must be an absolute path')
  })
})
