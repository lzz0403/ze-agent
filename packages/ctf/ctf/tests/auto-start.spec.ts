import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { diagnosticValue, resolveAutoStart, resolveDisabledTools, scheduleAutoStart } from '../src/index.ts'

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

  it('uses a fifteen-minute default window for hosted contest allocation', () => {
    expect(resolveAutoStart({
      autoStartPlatform: 'cyber-arena',
      autoStartWorkspace: resolve('fixture-contest'),
    })?.timeoutMs).toBe(900_000)
  })

  it('schedules startup after activation and consumes background failures', async () => {
    const failure = new Error('startup failed')
    const operation = vi.fn(async () => { throw failure })
    const onFailure = vi.fn()

    scheduleAutoStart(operation, onFailure)

    expect(operation).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(operation).toHaveBeenCalledOnce()
      expect(onFailure).toHaveBeenCalledWith(failure)
    })
  })

  it('renders non-enumerable Error details in runtime diagnostics', () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')

    expect(diagnosticValue(timeout)).toContain('"name":"TimeoutError"')
    expect(diagnosticValue(timeout)).toContain('"message":"The operation was aborted due to timeout"')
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
