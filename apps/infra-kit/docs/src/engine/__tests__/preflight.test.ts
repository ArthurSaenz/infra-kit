import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkPeers } from '../preflight.ts'

describe('checkPeers', () => {
  let root: string
  let caller: string

  const install = async (dir: string, name: string, version: string): Promise<void> => {
    const packageDir = path.join(dir, 'node_modules', name)

    await mkdir(packageDir, { recursive: true })
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name, version }), 'utf8')
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'docs-peers-'))
    caller = path.join(root, 'packages/docs')
    await mkdir(caller, { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('passes when every peer is installed at the wanted major', async () => {
    await install(caller, 'react', '19.3.1')
    await install(caller, '@tanstack/react-start', '1.170.0')

    expect(checkPeers(caller, { react: '^19.2.0', '@tanstack/react-start': '1.170.0' })).toEqual([])
  })

  it('names a missing peer and the line to add', () => {
    expect(checkPeers(caller, { react: '^19.2.0' })).toEqual([
      `react is not installed; add "react": "^19.2.0" to ${path.join(caller, 'package.json')}`,
    ])
  })

  it('names a peer on another major', async () => {
    await install(caller, 'react', '18.3.1')

    expect(checkPeers(caller, { react: '^19.2.0' })).toEqual([
      "react 18.3.1 does not match the engine's peer range ^19.2.0",
    ])
  })

  it('names an exactly pinned peer on another patch version', async () => {
    await install(caller, '@tanstack/react-start', '1.170.1')

    expect(checkPeers(caller, { '@tanstack/react-start': '1.170.0' })).toEqual([
      "@tanstack/react-start 1.170.1 does not match the engine's peer range 1.170.0",
    ])
  })

  it('accepts any version in the major for a caret range', async () => {
    await install(caller, 'react', '19.9.4')

    expect(checkPeers(caller, { react: '^19.2.0' })).toEqual([])
  })

  it('finds a peer installed further up, as Node does', async () => {
    await install(root, 'react', '19.3.1')

    expect(checkPeers(caller, { react: '^19.2.0' })).toEqual([])
  })

  it('skips the major check for an unpublished catalog range', async () => {
    await install(caller, 'react', '18.3.1')

    expect(checkPeers(caller, { react: 'catalog:' })).toEqual([])
  })

  it('ignores NODE_PATH, which the pnpm bin shim points at the engine dependencies', async () => {
    const engineModules = path.join(root, 'engine')

    await install(engineModules, 'react', '19.3.1')

    const saved = process.env.NODE_PATH

    process.env.NODE_PATH = path.join(engineModules, 'node_modules')

    try {
      expect(checkPeers(caller, { react: '^19.2.0' })).toHaveLength(1)
    } finally {
      process.env.NODE_PATH = saved
    }
  })
})
