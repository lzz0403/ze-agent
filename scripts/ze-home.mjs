import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const configuredHome = process.env.ZE_AGENT_HOME?.trim()

// The Ze launcher owns an isolated Harness home. Do not inherit DSH_HOME from
// another local DSH installation; use ZE_AGENT_HOME for an explicit override.
process.env.DSH_HOME = configuredHome === undefined || configuredHome === ''
  ? join(homedir(), '.zeagent')
  : resolve(configuredHome)
