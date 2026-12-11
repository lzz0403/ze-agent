/** Typed Ze CTF failures retained by tool results. */

import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ZeCtfErrorCode } from './types.ts'

export type { ZeCtfErrorCode } from './types.ts'

/** One package-owned structured failure. */
export class ZeCtfError extends HarnessError {
  override readonly code: ZeCtfErrorCode

  /**
   * @param message - actionable human-readable failure.
   * @param code - stable machine-routable identity.
   * @param options - optional chained cause.
   */
  constructor(message: string, code: ZeCtfErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}
