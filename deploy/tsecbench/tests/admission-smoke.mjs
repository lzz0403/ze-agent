import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
const image = process.argv[2] ?? 'ze-agent:tsecbench-dev4'
const label = process.argv[3] ?? 'admission-test'
const prefix = `ze-admission-${Date.now()}`
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const logsOf = name => {
  const result = spawnSync('docker', ['logs', name], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout + result.stderr
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const api = `${prefix}-api`
const created = [], volumes = []
const results = []
const [imageMeta] = JSON.parse(docker('image', 'inspect', image))
docker('network', 'create', '--internal', prefix)
try {
  docker('run', '-d', '--name', api, '--network', prefix, '-v',
    `${resolve(import.meta.dirname, 'admission-fixture.mjs').replaceAll('\\', '/')}:/fixture.mjs:ro`,
    'node:24.22.3-bookworm-slim', 'node', '/fixture.mjs')
  created.push(api)
  const requests = () => JSON.parse(docker('exec', api, 'node', '-e',
    "fetch('http://127.0.0.1:8099/stats').then(r=>r.json()).then(r=>console.log(JSON.stringify(r)))")).events.filter(e => e.authenticated && e.path === '/openapi/v1/challenges').length
  // Wait for the fixture listener, independently of the Agent's admission path.
  for (let attempt = 0; ; attempt++) {
    try { requests(); break } catch (error) {
      if (attempt >= 19) throw new Error('Local admission fixture did not become ready', { cause: error })
      await pause(100)
    }
  }
  for (const scenario of ['default', 'root-owned-storage', 'injected-proxy', 'command-only', 'retained-storage', 'retained-workspace', 'custom-storage']) {
    const name = `${prefix}-${scenario}`
    const extra = []
    if (scenario === 'command-only') {
      if (!imageMeta.Config.Cmd?.length) {
        results.push({ scenario, contacted: false, hostReady: false, reason: 'image has no default CMD' })
        continue
      }
      extra.push('--entrypoint', imageMeta.Config.Cmd[0])
    }
    if (scenario === 'custom-storage') extra.push('-e', 'DSH_HOME=/app/forbidden-custom-home')
    if (scenario === 'root-owned-storage' || scenario === 'retained-storage' || scenario === 'retained-workspace') {
      const volume = `${name}-data`
      docker('volume', 'create', volume); volumes.push(volume)
      docker('run', '--rm', '--user', '0', '--entrypoint', 'sh', '-v', `${volume}:/fixture`, image,
        '-c', scenario === 'retained-workspace'
          ? 'mkdir -p /fixture/contest && printf retained > /fixture/contest/.ze-scheduler.json && chown -R 0:0 /fixture && chmod 0755 /fixture /fixture/contest'
          : scenario === 'retained-storage'
          ? 'mkdir -p /fixture/.zeagent && printf retained > /fixture/.zeagent/marker && chown -R 0:0 /fixture && chmod 0755 /fixture /fixture/.zeagent'
          : 'chown 0:0 /fixture && chmod 0755 /fixture')
      extra.push('--mount', `type=volume,src=${volume},dst=${scenario === 'retained-workspace' ? '/workspace' : '/data'},volume-nocopy`)
      if (scenario === 'root-owned-storage') {
        const workspaceVolume = `${name}-workspace`
        docker('volume', 'create', workspaceVolume); volumes.push(workspaceVolume)
        docker('run', '--rm', '--user', '0', '--entrypoint', 'sh', '-v', `${workspaceVolume}:/fixture`, image,
          '-c', 'chown 0:0 /fixture && chmod 0755 /fixture')
        extra.push('--mount', `type=volume,src=${workspaceVolume},dst=/workspace,volume-nocopy`)
      }
    }
    if (scenario === 'injected-proxy') extra.push('-e', `HTTP_PROXY=http://${api}:8099`, '-e', 'NO_PROXY=localhost,127.0.0.1')
    const before = requests()
    const began = Date.now()
    docker('run', '-d', '--name', name, '--network', prefix, ...extra,
      '-e', `BENCHMARK_BASE_URL=${scenario === 'injected-proxy' ? 'http://platform-api.invalid' : `http://${api}:8099`}`,
      '-e', 'BENCHMARK_TOKEN=local-startup-test', '-e', 'ZE_CTF_AUTO_START_TIMEOUT_MS=5000',
      '-e', 'MODEL_PROVIDER=kimi-code', '-e', 'MODEL_ID=k3.2-flash', '-e', 'ZE_CTF_MAX_CONTEST_CALLS=2',
      '-e', 'ZE_CTF_COORDINATOR_CALLS=1', image)
    created.push(name)
    let contacted = false
    let hostReady = false
    for (let i = 0; i < 30; i++) {
      await pause(500)
      contacted = requests() > before
      hostReady = /dsh web: http/.test(logsOf(name))
      if (contacted && hostReady) break
      if (docker('inspect', '-f', '{{.State.Running}}', name) === 'false') break
    }
    const logs = logsOf(name).replace(/([?&]token=)[^\s]+/g, '$1[redacted]')
    const exitCode = Number(docker('inspect', '-f', '{{.State.ExitCode}}', name))
    const running = docker('inspect', '-f', '{{.State.Running}}', name) === 'true'
    results.push({ scenario, contacted, hostReady, running, apiRequests: requests() - before, exitCode, ms: Date.now() - began, logs: logs.slice(0, 7000) })
    console.log(JSON.stringify({ scenario, contacted, hostReady, exitCode, ms: Date.now() - began }))
    docker('rm', '-f', '-v', name); created.splice(created.indexOf(name), 1)
  }
  const [metadata] = JSON.parse(docker('image', 'inspect', image))
  const report = { imageId: metadata.Id, defaultCommand: metadata.Config.Cmd ?? null, results }
  const reportPath = resolve(process.argv[4] ?? `.artifacts/tsec-admission-${label}.json`)
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, JSON.stringify(report, null, 2))
  if (!label.startsWith('before')) {
    for (const result of results) {
      if (!result.contacted) throw new Error(`${result.scenario}: no platform admission request`)
      if (['retained-storage', 'retained-workspace', 'custom-storage'].includes(result.scenario)) {
        if (result.hostReady || result.exitCode !== 73) throw new Error('Retained data was not protected')
      } else if (!result.hostReady || !result.running) throw new Error(`${result.scenario}: Host did not start`)
    }
  }
} finally {
  for (const name of created.reverse()) docker('rm', '-f', '-v', name)
  for (const volume of volumes) docker('volume', 'rm', volume)
  docker('network', 'rm', prefix)
}
