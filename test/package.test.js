import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

const expectedFiles = [
  'LICENSE',
  'README.en.md',
  'README.md',
  'cordis.patch.yml',
  'docs/assets/message-header-navigation.jpg',
  'lib/client.js',
  'lib/index.js',
  'package.json',
]

test('npm 发布包只包含完整的运行时文件', () => {
  // `pnpm test` 通过生命周期脚本运行 Node，并给出 pnpm 的 JS 入口。直接用
  // `pnpm.cmd` 在 Windows 上会触发 spawnSync EINVAL；用当前 Node 执行该入口
  // 既避开 shell，也保持与启动测试的包管理器一致。
  const pnpmEntry = process.env.npm_execpath
  const command = pnpmEntry === undefined
    ? (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
    : process.execPath
  const args = pnpmEntry === undefined
    ? ['pack', '--dry-run', '--json']
    : [pnpmEntry, 'pack', '--dry-run', '--json']
  const output = execFileSync(command, args, { encoding: 'utf8' })
  const { files } = JSON.parse(output)

  assert.deepEqual(files.map(({ path }) => path).sort(), expectedFiles)
})
