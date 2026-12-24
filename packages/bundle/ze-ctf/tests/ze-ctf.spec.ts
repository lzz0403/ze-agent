import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { describe, expect, it } from 'vitest'

interface PatchRow {
  id?: string
  name?: string
  disabled?: { __jsExpr?: string }
  config?: Record<string, unknown>
  insert?: PatchRow[]
}

describe('dsh-ze-ctf bundle', () => {
  it('mounts one provider-neutral model route selected from the environment', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    const patchPath = resolve(root, manifest.dsh?.bundle?.patch ?? '')
    const parsed = parseEntryYaml(readFileSync(patchPath, 'utf8'))
    if (!Array.isArray(parsed)) throw new TypeError('ze-ctf patch must be a patch list')
    const patches = parsed as PatchRow[]
    const inserted = patches.flatMap(patch => patch.insert ?? [])
    const provider = inserted.find(row => row.id === 'llm-pi-ai-ze-model')
    const defaults = patches.find(row => row.id === 'agent-default-model')

    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-llm-pi-ai')
    expect(provider).toMatchObject({
      name: '@deepseek-ai/dsh-llm-pi-ai/provider',
      disabled: { __jsExpr: '!process.env.MODEL_API_KEY' },
      config: {
        apiKeyEnv: 'MODEL_API_KEY',
      },
    })
    expect((provider?.config?.['provider'] as { __jsExpr: string }).__jsExpr).toContain("opencode: 'opencode-go'")
    expect((provider?.config?.['displayName'] as { __jsExpr: string }).__jsExpr).toContain("opencode: 'OpenCode Go'")
    expect((provider?.config?.['baseURL'] as { __jsExpr: string }).__jsExpr).toContain('process.env.MODEL_BASE_URL')
    expect((defaults?.config?.['provider'] as { __jsExpr: string }).__jsExpr).toContain("opencode: 'opencode-go'")
    expect((defaults?.config?.['model'] as { __jsExpr: string }).__jsExpr).toContain('process.env.MODEL_ID')
  })

  it.each([
    ['kimi', 'moonshotai-cn', 'kimi-k3.1-pro', 'https://api.moonshot.cn/v1'],
    ['kimi-code', 'kimi-coding', 'k3.2-flash', 'https://api.kimi.com/coding/v1'],
  ])('registers the selected %s model and preserves reasoning/tool history', (selected, route, model, baseURL) => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const patches = parseEntryYaml(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')) as PatchRow[]
    const row = patches.flatMap(patch => patch.insert ?? []).find(item => item.id === 'llm-pi-ai-ze-model')!
    const evaluate = (field: string, env: Record<string, string>): unknown => {
      const expr = row.config?.[field] as { __jsExpr: string }
      const result: unknown = runInNewContext(`(${expr.__jsExpr})`, { process: { env } })
      return result
    }
    const env = { MODEL_PROVIDER: selected }
    expect(evaluate('provider', env)).toBe(route)
    expect(evaluate('baseURL', env)).toBe(baseURL)
    expect(evaluate('models', env)).toMatchObject([{ id: model, compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'openai' } }])
    expect(evaluate('models', { ...env, MODEL_ID: 'private-kimi-model' })).toMatchObject([{ id: 'private-kimi-model' }])
    expect(evaluate('baseURL', { ...env, MODEL_BASE_URL: 'https://gateway.example/v1' })).toBe('https://gateway.example/v1')
    if (selected === 'kimi-code') {
      for (const host of ['api.kimi.com', 'api.kimi.ai']) {
        for (const suffix of ['/coding', '/coding/']) {
          expect(evaluate('baseURL', { ...env, MODEL_BASE_URL: `https://${host}${suffix}` })).toBe(`https://${host}/coding/v1`)
        }
      }
      expect(evaluate('baseURL', { ...env, MODEL_BASE_URL: 'https://gateway.example/coding/' })).toBe('https://gateway.example/coding/')
    }
  })
})
