// The Copilot runtime is a per-platform npm package (@microsoft/copilot-sdk-
// <os>-<arch>), and npm installs only the one for the machine it runs on —
// so a Windows installer built on Linux would ship the Linux runtime and
// Copilot would not start. Before a Windows build, fetch the win32-x64
// package at exactly the version the SDK pins and unpack it beside the
// others (backend/node_modules/@microsoft/), without touching the installed
// tree. package.json's build.files leaves the other platforms out of the
// installer. Idempotent: an existing copy at the right version is kept.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const scope = path.join(root, 'backend', 'node_modules', '@microsoft')
const name = '@microsoft/copilot-sdk-win32-x64'
const sdk = JSON.parse(readFileSync(path.join(scope, 'copilot-sdk', 'package.json'), 'utf8'))
const version = sdk.optionalDependencies?.[name]
if (!version) {
  console.error(`copilot-runtime-win: ${name} is not among the SDK's optionalDependencies — revisit this script`)
  process.exit(1)
}

const target = path.join(scope, 'copilot-sdk-win32-x64')
const have = existsSync(path.join(target, 'package.json'))
  ? JSON.parse(readFileSync(path.join(target, 'package.json'), 'utf8')).version
  : null
if (have === version) process.exit(0)

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const work = mkdtempSync(path.join(tmpdir(), 'copilot-runtime-'))
try {
  // npm pack downloads the published tarball (checked against the registry's integrity).
  const tgz = execFileSync(npm, ['pack', `${name}@${version}`, '--silent', '--pack-destination', work], { encoding: 'utf8' }).trim().split('\n').pop()
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  execFileSync('tar', ['-xzf', path.join(work, tgz), '-C', target, '--strip-components=1'])
  console.log(`copilot-runtime-win: ${name}@${version} ready`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
