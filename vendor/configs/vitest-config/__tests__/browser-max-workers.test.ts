import { availableParallelism } from 'node:os'
import { describe, expect, it } from 'vitest'

import { defineBrowserConfig, defineNodeConfig, defineReactBrowserConfig } from '../src/index.js'

const dirname = import.meta.dirname

describe('browser worker cap', () => {
  it.each([
    ['defineBrowserConfig', defineBrowserConfig],
    ['defineReactBrowserConfig', defineReactBrowserConfig],
  ])('%s caps workers at four, or at the core count on a smaller machine', (_name, define) => {
    expect(define(dirname).test?.maxWorkers).toBe(Math.min(4, availableParallelism()))
  })

  it('lets a consumer set its own count', () => {
    expect(defineReactBrowserConfig(dirname, { test: { maxWorkers: 8 } }).test?.maxWorkers).toBe(8)
  })

  it('leaves node projects uncapped', () => {
    expect(defineNodeConfig(dirname).test?.maxWorkers).toBeUndefined()
  })
})
