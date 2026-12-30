import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildEnvClearLines } from 'src/commands/env-clear/env-clear'
import { buildEnvLoadFileLines } from 'src/commands/env-load/env-load'

import { buildShellBlock } from '../shell-block'

/**
 * The `ik` / `infra-kit` functions run in a real zsh against a stub binary: the stub plays the menu and
 * writes the session files, the probe reads what the calling shell ended up with.
 */

const SESSION = 'abcd1234'

let root: string
let sessionDir: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-function-'))
  sessionDir = path.join(root, 'cache', 'infra-kit', SESSION)
  fs.mkdirSync(path.join(root, 'bin'))
  fs.writeFileSync(path.join(root, 'rc.zsh'), `${buildShellBlock()}\n`)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const loadFile = (foo: string): string => {
  const lines = buildEnvLoadFileLines({
    pairs: [
      ['FOO', foo],
      ['dir', 'D'],
    ],
    config: 'dev',
    project: 'p',
    projectRoot: '/repo',
    loadedAt: '2026-01-01T00:00:00.000Z',
  })

  return `${lines.join('\n')}\n`
}

const clearFile = (): string => {
  return `${buildEnvClearLines(['FOO', 'dir']).join('\n')}\n`
}

/** `menu` is what the stub does when run bare; with arguments it echoes them. */
const stubBin = (menu: string): void => {
  const script = `#!/bin/sh\nif [ $# -gt 0 ]; then echo "args:$*"; exit 3; fi\nD='${sessionDir}'\n${menu}\n`

  fs.writeFileSync(path.join(root, 'bin', 'infra-kit'), script, { mode: 0o755 })
}

const writeFixture = (name: string, content: string): string => {
  const file = path.join(root, name)

  fs.writeFileSync(file, content)

  return file
}

const zsh = (script: string): string => {
  const result = spawnSync('/bin/zsh', ['-f', '-c', `source '${root}/rc.zsh'\n${script}`], {
    env: {
      HOME: root,
      PATH: `${root}/bin:/usr/bin:/bin`,
      XDG_CACHE_HOME: path.join(root, 'cache'),
      INFRA_KIT_SESSION: SESSION,
    },
    encoding: 'utf8',
  })

  expect(result.stderr).toBe('')

  return result.stdout
}

// eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
const PROBE = 'echo "code=$? FOO=[${FOO:-}] dir=[${dir:-}]"'

describe('the ik / infra-kit shell functions', () => {
  it.each(['ik', 'infra-kit'])('%s: a load picked in the menu reaches the calling shell', (name) => {
    const load = writeFixture('load', loadFile('one'))

    stubBin(`mkdir -p "$D"; cp '${load}' "$D/env-load.sh"`)

    expect(zsh(`${name}; ${PROBE}`)).toBe('args:env-status\ncode=0 FOO=[one] dir=[D]\n')
  })

  it('a clear picked in the menu unsets the vars in the calling shell', () => {
    const clear = writeFixture('clear', clearFile())

    fs.mkdirSync(sessionDir, { recursive: true })
    fs.writeFileSync(path.join(sessionDir, 'env-load.sh'), loadFile('one'))
    stubBin(`sleep 0.05; cp '${clear}' "$D/env-clear.sh"; rm "$D/env-load.sh"`)

    expect(zsh(`source '${sessionDir}/env-load.sh'; ik; ${PROBE}`)).toBe('args:env-status\ncode=0 FOO=[] dir=[]\n')
  })

  it('a clear then a load in one menu run ends on the load', () => {
    const clear = writeFixture('clear', clearFile())
    const load = writeFixture('load', loadFile('two'))

    fs.mkdirSync(sessionDir, { recursive: true })
    stubBin(`sleep 0.05; cp '${clear}' "$D/env-clear.sh"; cp '${load}' "$D/env-load.sh"`)

    expect(zsh(`ik; ${PROBE}`)).toContain('FOO=[two]')
  })

  it('a menu run that loads nothing leaves the shell alone, keeps the exit code and leaves no marker', () => {
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.writeFileSync(path.join(sessionDir, 'env-load.sh'), loadFile('stale'))
    fs.utimesSync(path.join(sessionDir, 'env-load.sh'), 1_700_000_000, 1_700_000_000)
    stubBin('exit 7')

    expect(zsh(`ik; ${PROBE}`)).toBe('code=7 FOO=[] dir=[]\n')
    expect(fs.readdirSync(sessionDir)).toEqual(['env-load.sh'])
  })

  it('with arguments it is the plain binary: argv, stdout and exit code untouched', () => {
    stubBin('exit 0')

    expect(zsh(`ik env-load -c 'a b'; ${PROBE}`)).toBe('args:env-load -c a b\ncode=3 FOO=[] dir=[]\n')
  })

  it('survives a user alias of the same name', () => {
    stubBin('exit 0')
    fs.writeFileSync(path.join(root, 'rc.zsh'), `alias ik='pnpm exec infra-kit'\n${buildShellBlock()}\necho end\n`)

    expect(zsh(':')).toBe('end\n')
  })

  it('defines no underscore-prefixed function, which Claude Code shell snapshots drop', () => {
    expect(buildShellBlock()).not.toMatch(/^(?:function )?_\w+ ?(?:\(\)|\{)/m)
  })
})
