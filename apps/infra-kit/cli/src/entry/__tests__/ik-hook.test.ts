import type * as esbuild from 'esbuild'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildIkHook,
  cleanupHarness,
  copyLauncher,
  parseDeny,
  runIkHook,
  runLauncher,
  shimBinDir,
} from '../../lib/claude-hooks/__tests__/helpers/hook-harness'
import { LANE_NAMES } from '../../lib/claude-hooks/lane-table'

let entryPath = ''
let metafile: esbuild.Metafile

beforeAll(async () => {
  ;({ entryPath, metafile } = await buildIkHook())
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

describe('ik-hook exit contract (AC6)', () => {
  it('--lanes exits 0 and lists exactly the lane table', () => {
    expect(runIkHook(entryPath, ['--lanes'])).toMatchObject({ status: 0, stdout: `${LANE_NAMES.join('\n')}\n` })
  })

  it.each([
    { name: 'no argument', argv: [] },
    { name: 'an unknown lane', argv: ['session-check'] },
    { name: 'two lanes', argv: ['bash-deploy', 'bash-advise'] },
    { name: '--lanes with an extra argument', argv: ['--lanes', 'x'] },
    { name: 'an unknown flag', argv: ['--help'] },
  ])('exits 64 on $name, with usage on stderr and nothing on stdout', ({ argv }) => {
    const result = runIkHook(entryPath, argv)

    expect(result.status).toBe(64)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('usage: ik-hook <lane>')
  })

  // Exit 2 is the harness's block channel, so it may come only from a rendered block verdict — never
  // from a crash, a usage error or an unknown lane. On an empty event with no CLAUDE_PROJECT_DIR the
  // one lane that renders a block is subagent-qa, which fails closed exactly as the legacy gate did.
  it('never exits 2 outside a verdict', () => {
    const runs = [
      ['--lanes'],
      [],
      ['nope'],
      ...LANE_NAMES.map((lane) => {
        return [lane]
      }),
    ].map((argv) => {
      return { argv, result: runIkHook(entryPath, argv) }
    })

    const exit2 = runs.filter(({ result }) => {
      return result.status === 2
    })

    expect(
      exit2.map(({ argv }) => {
        return argv.join(' ')
      }),
    ).toEqual(['subagent-qa'])

    expect(exit2[0]!.result).toMatchObject({
      stdout: '',
      stderr: 'quality-gates: CLAUDE_PROJECT_DIR not set — cannot run QA, failing closed.\n',
    })
  })
})

// The shipped bin has no way to fail on purpose, and must not get one (R8). So this suite builds its own
// bundle, in which an esbuild plugin resolves the deploy lane to a module that throws: the entry, the
// launcher and the shim are the real ones, and only the lane is swapped.
describe('ik-hook internal error (AC6, exit 70)', () => {
  const THROWING_LANE = resolve(import.meta.dirname, '__fixtures__/throwing-lane.ts')
  const EVENT = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
  let brokenEntry = ''

  beforeAll(async () => {
    const swapDeployLane: esbuild.Plugin = {
      name: 'swap-deploy-lane',
      setup: (build) => {
        build.onResolve({ filter: /claude-hooks\/lanes\/bash-deploy$/ }, () => {
          return { path: THROWING_LANE }
        })
      },
    }

    ;({ entryPath: brokenEntry } = await buildIkHook({ plugins: [swapDeployLane] }))
  }, 60_000)

  it('exits 70 with an internal-error line and nothing a launcher could read as a verdict', () => {
    const result = runIkHook(brokenEntry, ['bash-deploy'], { input: EVENT })

    expect(result.status).toBe(70)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('ik-hook bash-deploy: internal error: fixture lane threw\n')
  })

  it('makes the closed lane DENY through the launcher, naming exit 70', () => {
    const result = runLauncher(copyLauncher(), 'bash-deploy', { input: EVENT, path: shimBinDir(brokenEntry) })

    expect(result.status).toBe(0)
    expect(parseDeny(result.stdout)?.reason).toContain('(exit 70)')
  })
})

describe('ik-hook bundle shape (S-1, AC5)', () => {
  const ENTRY_SOURCE = resolve(import.meta.dirname, '../ik-hook.ts')

  it('puts the hashbang on line 1', () => {
    expect(readFileSync(entryPath, 'utf8').split('\n')[0]).toBe('#!/usr/bin/env node')
  })

  it('statically imports only event, verdict, lane-table and node builtins', () => {
    const source = readFileSync(ENTRY_SOURCE, 'utf8')

    const valueImports = [...source.matchAll(/^import (?!type )[^'"]*from '([^']+)'/gm)].map((match) => {
      return match[1]
    })

    expect(valueImports.length, 'no import found — this guard would test nothing').toBeGreaterThan(0)

    expect(
      valueImports.filter((specifier) => {
        return (
          !specifier?.startsWith('node:') &&
          !['src/lib/claude-hooks/event', 'src/lib/claude-hooks/verdict', 'src/lib/claude-hooks/lane-table'].includes(
            specifier ?? '',
          )
        )
      }),
    ).toEqual([])
  })

  it('emits each lane as its own lazy chunk', () => {
    const entryKey = Object.keys(metafile.outputs).find((key) => {
      return key.endsWith('/ik-hook.js')
    })!

    const entry = metafile.outputs[entryKey]!
    const entryInputs = Object.keys(entry.inputs)

    expect(
      entryInputs.filter((input) => {
        return input.includes('claude-hooks/lanes/')
      }),
      'a lane bundled into the entry loads on every hook call',
    ).toEqual([])

    expect(
      entry.imports.filter((imported) => {
        return imported.kind === 'dynamic-import'
      }),
    ).toHaveLength(LANE_NAMES.length)

    expect(
      entry.imports.filter((imported) => {
        return imported.external && !imported.path.startsWith('node:')
      }),
      'the entry must load no package',
    ).toEqual([])
  })
})
