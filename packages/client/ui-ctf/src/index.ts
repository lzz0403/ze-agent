/** Host configuration for the optional native contest pages. */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

/** Page refresh pacing synchronized from the Host to the browser. */
export interface Config {
  /** Milliseconds between visible contest-page refreshes; at least 1000. */
  readonly refreshIntervalMs: Volatile<number>
}

/** Validate refresh pacing before publishing its synchronized value. */
export const Config = Schema.object({
  refreshIntervalMs: Schema.natural().min(1_000).default(5_000).volatile(),
})

/**
 * Validate page configuration without starting Host work.
 * @param _ctx - Host plugin scope; unused.
 * @param _config - Validated refresh pacing, synchronized to the browser.
 */
export function apply(_ctx: Context, _config: Config): void {}
