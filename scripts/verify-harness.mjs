import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import manifest from '../package.json' with { type: 'json' }

const version = manifest.devDependencies['@deepseek-ai/dsh-tools']
const home = await mkdtemp(join(tmpdir(), 'dsh-msg-'))
const patch = join(home, 'probe.yml')
const dsh = process.env.DSH_BIN || join(home, 'node_modules', '.bin', 'dsh')
const env = { PATH: process.env.PATH, DSH_HOME: home }
const options = { cwd: home, env, encoding: 'utf8', timeout: 120_000 }

async function runPhase(phase) {
  const child = spawn(dsh, [
    '--profile', 'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open',
  ], { cwd: home, env: { ...env, DSH_MSG_PHASE: phase }, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  const timeout = setTimeout(() => child.kill('SIGKILL'), 45_000)
  const lines = createInterface({ input: child.stdout })
  let diagnostics = ''
  child.stderr.on('data', chunk => { diagnostics += chunk })
  try {
    for await (const line of lines) {
      if (line === 'DSH_MSG_PASS') {
        console.log('PASS', phase)
        return
      }
      if (line === 'DSH_MSG_FAIL') break
      if (!line.startsWith('dsh web:')) diagnostics += line + '\n'
    }
    throw new Error(phase + ' failed: ' + diagnostics.replace(/token=[^\s&]+/g, 'token=[redacted]'))
  } finally {
    child.kill('SIGTERM')
    await closed
    clearTimeout(timeout)
  }
}

try {
  if (!process.env.DSH_BIN) {
    execFileSync('npm', ['install', '--prefix', home, '--ignore-scripts', '--no-audit', '--no-fund',
      '@deepseek-ai/dsh@' + version], { stdio: 'inherit' })
  }
  const actual = execFileSync(dsh, ['--version'], options).trim()
  console.log('Node', process.version, 'Harness', actual, 'plugin', manifest.version, manifest.devDependencies)
  assert.equal(actual, version)
  execFileSync('pnpm', ['pack', '--pack-destination', home], { stdio: 'inherit' })
  const tarball = join(home, manifest.name + '-' + manifest.version + '.tgz')
  execFileSync(dsh, ['plugin', '--profile', 'web', 'add', tarball, '--ignore-scripts'], options)
  const probe = resolve(import.meta.dirname, 'harness-probe.mjs')
  await writeFile(patch, JSON.stringify([{ insert: [{ id: 'message-probe', name: probe }] }]))
  for (const phase of ['create', 'deliver', 'restart']) await runPhase(phase)
} finally {
  await rm(home, { recursive: true, force: true })
}
