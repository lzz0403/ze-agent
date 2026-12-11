import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { diagnosticValue, resolveAutoStart, resolveDisabledTools } from '../src/index.ts'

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

describe('Ze CTF deployment policy', () => {
  it('parses and deduplicates comma- and whitespace-separated tool names', () => {
    expect(resolveDisabledTools(' web_search,web_fetch\n bash  web_search '))
      .toEqual(['web_search', 'web_fetch', 'bash'])
    expect(resolveDisabledTools(undefined)).toEqual([])
  })

  it('rejects the reserved program entry', () => {
    expect(() => resolveDisabledTools('web_search,run_code')).toThrow('cannot contain reserved')
  })

  it('redacts credentials and bounds diagnostics', () => {
    const rendered = diagnosticValue({ apiKey: 'secret', message: 'Bearer abc123 sk-abcdefghijk' }, 80)
    expect(rendered).toContain('"apiKey":"[redacted]"')
    expect(rendered).toContain('Bearer [redacted]')
    expect(rendered).toContain('sk-[redacted]')
    expect(rendered.length).toBeLessThanOrEqual(80)
  })
})
