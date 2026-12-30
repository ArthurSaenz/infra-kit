import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { $ } from 'zx'

import { renameProdInRepoCommands, renameProdInTokenStores } from '../rename-prod-observability'

// Interpolated, so `ik setup` in this very repo does not rewrite the fixture.
const OLD = 'prod_observability'

let dir: string

const write = (relative: string, content: string): string => {
  const filePath = path.join(dir, relative)

  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)

  return filePath
}

const storePathOf = (project: string): string => {
  return path.join('.infra-kit', 'projects', project, 'tokens.json')
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rename-prod-')))
  vi.spyOn(os, 'homedir').mockReturnValue(dir)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('renameProdInTokenStores', () => {
  it('renames the key in every project store, at 0600, and is a no-op the second time', () => {
    const hulyo = write(storePathOf('hulyo'), JSON.stringify({ version: 1, envs: { dev: 'd', [OLD]: 'o' } }))

    write(storePathOf('travelist'), JSON.stringify({ envs: { [OLD]: 'o' } }))
    write(storePathOf('nomadream'), JSON.stringify({ envs: { prod: 'p' } }))

    expect(renameProdInTokenStores().sort()).toEqual(['hulyo', 'travelist'])
    expect(JSON.parse(fs.readFileSync(hulyo, 'utf-8'))).toEqual({ version: 1, envs: { dev: 'd', prod: 'o' } })
    expect(fs.statSync(hulyo).mode & 0o777).toBe(0o600)
    expect(renameProdInTokenStores()).toEqual([])
  })

  it('leaves a malformed store byte for byte, and tolerates a machine with no projects', () => {
    expect(renameProdInTokenStores()).toEqual([])

    const broken = write(storePathOf('broken'), `{ "envs": { "${OLD}": `)
    const before = fs.readFileSync(broken, 'utf-8')

    expect(renameProdInTokenStores()).toEqual([])
    expect(fs.readFileSync(broken, 'utf-8')).toBe(before)
  })
})

describe('renameProdInRepoCommands', () => {
  const text = [
    `Run ik env-load -c ${OLD} first, or infra-kit env-load --config=${OLD}|dev.`,
    `Then set the secret in the ${OLD} Doppler config.`,
    '',
  ].join('\n')

  beforeEach(async () => {
    write('docs/a.md', text)
    write('docs/other.md', `The ${OLD} config.\n`)
    // eslint-disable-next-line sonarjs/file-permissions -- the executable bit is what the rewrite must keep
    fs.chmodSync(write('run.sh', `# ik env-load -c ${OLD} && bash run.sh\n`), 0o755)
    await $({ cwd: dir, quiet: true })`git init -q && git add -A`
    write('untracked.md', text)
  })

  it('rewrites the command and keeps every mention of the Doppler config', async () => {
    await expect(renameProdInRepoCommands(dir, { write: true })).resolves.toEqual(['docs/a.md', 'run.sh'])

    expect(fs.readFileSync(path.join(dir, 'docs/a.md'), 'utf-8')).toBe(
      [
        'Run ik env-load -c prod first, or infra-kit env-load --config=prod|dev.',
        `Then set the secret in the ${OLD} Doppler config.`,
        '',
      ].join('\n'),
    )

    expect(fs.statSync(path.join(dir, 'run.sh')).mode & 0o777).toBe(0o755)
    expect(fs.readFileSync(path.join(dir, 'untracked.md'), 'utf-8')).toBe(text)
    await expect(renameProdInRepoCommands(dir, { write: true })).resolves.toEqual([])
  })

  it('only names the files when it may not write', async () => {
    await expect(renameProdInRepoCommands(dir, { write: false })).resolves.toEqual(['docs/a.md', 'run.sh'])
    expect(fs.readFileSync(path.join(dir, 'docs/a.md'), 'utf-8')).toBe(text)
  })
})
