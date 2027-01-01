import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { servicePath, unresolvedCommands } from '../service-path'

let root = ''

const dir = (name: string): string => {
  const full = path.join(root, name)

  fs.mkdirSync(full, { recursive: true })

  return full
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-path-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('servicePath', () => {
  it('drops missing, relative, repeated and checkout-local directories, and keeps the order', () => {
    const [a, b] = [dir('a'), dir('b')]
    const input = [dir('repo/node_modules/.bin'), b, path.join(root, 'gone'), 'bin', '', a, b].join(path.delimiter)

    expect(servicePath(input)).toBe([b, a].join(path.delimiter))
  })
})

describe('unresolvedCommands', () => {
  it('names what the PATH does not find; a file without the execute bit does not count', () => {
    const [a, b] = [dir('a'), dir('b')]

    fs.writeFileSync(path.join(a, 'git'), '', { mode: 0o755 })
    fs.writeFileSync(path.join(b, 'infra-kit'), '', { mode: 0o755 })
    fs.writeFileSync(path.join(b, 'pnpm'), '', { mode: 0o644 })

    expect(unresolvedCommands([a, b].join(path.delimiter))).toEqual(['pnpm'])
    expect(unresolvedCommands('')).toEqual(['infra-kit', 'git', 'pnpm'])
  })
})
