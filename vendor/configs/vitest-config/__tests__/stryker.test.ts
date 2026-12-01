import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { describe, expect, it } from 'vitest'

import { defineStrykerConfig } from '../src/stryker.js'

const dirname = import.meta.dirname

describe('defineStrykerConfig', () => {
  const config = defineStrykerConfig(dirname)

  it('runs the vitest runner against the sandbox config', () => {
    const vitest = config.vitest as { configFile?: string } | undefined

    expect(config.testRunner).toBe('vitest')
    expect(vitest?.configFile === undefined || !isAbsolute(vitest.configFile)).toBe(true)
  })

  it('removes the sandbox after every run and never fails a run on score', () => {
    expect(config.cleanTempDir).toBe('always')
    expect(config.tempDirName).toBe('.stryker-tmp')
    expect(config.thresholds?.break).toBeNull()
  })

  it('keeps the incremental state and the report under .stryker/', () => {
    expect(config.incremental).toBe(true)
    expect(config.incrementalFile).toBe('.stryker/incremental.json')
    expect(config.htmlReporter?.fileName).toBe('.stryker/report.html')
  })

  it('loads the runner plugin from an existing absolute file path', () => {
    const [plugin] = config.plugins ?? []

    expect(config.plugins).toHaveLength(1)
    expect(isAbsolute(plugin!)).toBe(true)
    expect(existsSync(plugin!)).toBe(true)
  })

  it('lets overrides win, merging nested objects and replacing arrays', () => {
    const overridden = defineStrykerConfig(dirname, {
      mutate: ['src/only.ts'],
      thresholds: { break: 50 },
      vitest: { related: false },
      concurrency: 2,
    })

    expect(overridden.mutate).toEqual(['src/only.ts'])
    expect(overridden.thresholds).toEqual({ high: 80, low: 60, break: 50 })
    expect(overridden.vitest).toEqual({ pool: 'threads', related: false })
    expect(overridden.concurrency).toBe(2)
    expect(overridden.testRunner).toBe('vitest')
  })
})
