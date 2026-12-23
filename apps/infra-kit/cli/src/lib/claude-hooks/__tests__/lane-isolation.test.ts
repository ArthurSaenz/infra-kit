// Lane isolation is STATIC (plan AC5): what a lane's process can load is the esbuild metafile closure
// of its chunk. A runtime check would run the other lane in a clean env, where it cannot fail for the
// reason this guards against — a broken advisory chunk taking the deploy guard down with it.
import type * as esbuild from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { LANE_NAMES } from '../lane-table'
import { buildIkHook, cleanupHarness } from './helpers/hook-harness'

let metafile: esbuild.Metafile

beforeAll(async () => {
  ;({ metafile } = await buildIkHook())
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

interface Closure {
  /** Source modules bundled into the closure's chunks. */
  inputs: string[]
  /** Specifiers left external: packages and node builtins. */
  externals: string[]
}

/** Every chunk reachable from `start` through any import kind, static or dynamic. */
const closureOf = (outputs: esbuild.Metafile['outputs'], start: string): Closure => {
  const seen = new Set<string>()
  const externals = new Set<string>()
  const pending = [start]

  while (pending.length > 0) {
    const key = pending.pop()!

    if (seen.has(key)) continue
    seen.add(key)

    for (const imported of outputs[key]?.imports ?? []) {
      if (imported.external) externals.add(imported.path)
      else pending.push(imported.path)
    }
  }

  return {
    inputs: [...seen].flatMap((key) => {
      return Object.keys(outputs[key]?.inputs ?? {})
    }),
    externals: [...externals],
  }
}

const laneChunk = (lane: string): string => {
  // The module the lane loader names: `lanes/<lane>.ts`, or a folder's `index.ts`.
  const laneModule = new RegExp(String.raw`src/lib/claude-hooks/lanes/${lane}(?:\.ts|/index\.ts)$`)

  const key = Object.keys(metafile.outputs).find((output) => {
    return Object.keys(metafile.outputs[output]!.inputs).some((input) => {
      return laneModule.test(input)
    })
  })

  if (key === undefined) throw new Error(`no chunk holds lane ${lane}: the lane-isolation check would test nothing`)

  return key
}

const FORBIDDEN_IN_DEPLOY = [
  'claude-hooks/lanes/bash-advise',
  'claude-hooks/lanes/edit-check',
  'claude-hooks/lanes/subagent-qa',
]

const FORBIDDEN_SOURCES = [
  'src/entry/program',
  'src/tui',
  'src/dev',
  'src/lib/update-check',
  'src/lib/logger',
  'src/lib/infra-kit-config',
  'src/lib/config-migrations',
  'src/lib/config-bootstrap',
]

const FORBIDDEN_PACKAGES = /^(?:commander|ink|react|pino|zx|zod|@inquirer\/[^/]+)(?:\/|$)/

/** Package specifiers from bundled `node_modules` paths and from externals alike. */
const packagesIn = (closure: Closure): string[] => {
  const bundled = closure.inputs.flatMap((input) => {
    const match = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/.exec(input)

    return match?.[1] === undefined ? [] : [match[1]]
  })

  return [...bundled, ...closure.externals]
}

describe('lane isolation (AC5)', () => {
  it('keeps every advisory and toolchain lane, and zod, out of the bash-deploy closure', () => {
    const closure = closureOf(metafile.outputs, laneChunk('bash-deploy'))

    expect(
      closure.inputs.some((input) => {
        return input.includes('lanes/bash-deploy.ts')
      }),
    ).toBe(true)

    expect(
      closure.inputs.filter((input) => {
        return FORBIDDEN_IN_DEPLOY.some((forbidden) => {
          return input.includes(forbidden)
        })
      }),
    ).toEqual([])

    expect(
      packagesIn(closure).filter((name) => {
        return /^zod(?:\/|$)/.test(name)
      }),
    ).toEqual([])
  })

  it.each(LANE_NAMES)('keeps the CLI machinery out of the %s closure', (lane) => {
    const closure = closureOf(metafile.outputs, laneChunk(lane))

    expect(
      closure.inputs.filter((input) => {
        return FORBIDDEN_SOURCES.some((forbidden) => {
          return input.includes(forbidden)
        })
      }),
    ).toEqual([])

    expect(
      packagesIn(closure).filter((name) => {
        return FORBIDDEN_PACKAGES.test(name) && !/^zod(?:\/|$)/.test(name)
      }),
    ).toEqual([])
  })

  it('loads only event, verdict, lane-table and node builtins statically from the ik-hook entry', () => {
    const entryKey = Object.keys(metafile.outputs).find((key) => {
      return key.endsWith('/ik-hook.js')
    })!

    // Static edges only: the lanes are dynamic imports by design.
    const seen = new Set<string>()
    const externals: string[] = []
    const pending = [entryKey]

    while (pending.length > 0) {
      const key = pending.pop()!

      if (seen.has(key)) continue
      seen.add(key)

      for (const imported of metafile.outputs[key]?.imports ?? []) {
        if (imported.kind !== 'import-statement') continue
        if (imported.external) externals.push(imported.path)
        else pending.push(imported.path)
      }
    }

    const inputs = [...seen].flatMap((key) => {
      return Object.keys(metafile.outputs[key]?.inputs ?? {})
    })

    expect(inputs).toContain('src/entry/ik-hook.ts')

    expect(
      inputs.filter((input) => {
        return ![
          'src/entry/ik-hook.ts',
          'src/lib/claude-hooks/event.ts',
          'src/lib/claude-hooks/verdict.ts',
          'src/lib/claude-hooks/lane-table.ts',
        ].includes(input)
      }),
    ).toEqual([])

    expect(
      externals.filter((specifier) => {
        return !specifier.startsWith('node:')
      }),
    ).toEqual([])
  })
})
