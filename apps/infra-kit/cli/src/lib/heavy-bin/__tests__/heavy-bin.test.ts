import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { findPackageRoot, heavyBinPath, lsofCommand } from '../heavy-bin'

const PACKAGE_ROOT = path.join(import.meta.dirname, '..', '..', '..', '..')

const scratch: string[] = []

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const tree = (manifests: Record<string, string>): string => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-bin-')))

  scratch.push(root)
  for (const [dir, name] of Object.entries(manifests)) {
    fs.mkdirSync(path.join(root, dir), { recursive: true })
    fs.writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify({ name }))
  }

  return root
}

describe('findPackageRoot', () => {
  it('finds the infra-kit manifest from different depths, skipping other packages', () => {
    const root = tree({ a: 'workspace-root', 'a/pkg': 'infra-kit', 'a/pkg/dist/chunks': 'dist-marker' })

    expect(findPackageRoot(path.join(root, 'a/pkg/dist/chunks'))).toBe(path.join(root, 'a/pkg'))
    expect(findPackageRoot(path.join(root, 'a/pkg'))).toBe(path.join(root, 'a/pkg'))
  })

  it('throws when no manifest on the way up is named infra-kit', () => {
    const root = tree({ a: 'something-else' })

    expect(() => {
      return findPackageRoot(path.join(root, 'a'))
    }).toThrow(/infra-kit/)
  })
})

describe('heavyBinPath', () => {
  it('names the bin of this package, never a dist path', () => {
    const bin = heavyBinPath()

    expect(bin).toBe(path.join(PACKAGE_ROOT, 'bin', 'ik-heavy.mjs'))
    expect(bin.split(path.sep)).not.toContain('dist')
    expect(fs.existsSync(bin)).toBe(true)
  })
})

describe('lsofCommand', () => {
  it('names the listener of one port', () => {
    expect(lsofCommand(29_100)).toBe('lsof -nP -iTCP:29100 -sTCP:LISTEN')
  })
})
