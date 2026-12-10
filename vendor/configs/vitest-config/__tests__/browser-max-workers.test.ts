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

  it('puts browser projects in their own group, so a node project can sit beside them', () => {
    expect(defineReactBrowserConfig(dirname).test?.sequence?.groupOrder).toBe(1)
    expect(defineNodeConfig(dirname).test?.sequence?.groupOrder).toBeUndefined()
  })

  it('leaves node projects uncapped', () => {
    expect(defineNodeConfig(dirname).test?.maxWorkers).toBeUndefined()
  })
})
