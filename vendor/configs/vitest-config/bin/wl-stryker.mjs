#!/usr/bin/env node
// Stryker is a dependency of this package only, so consumers reach its CLI through this bin
// instead of a hoisted `stryker`.
import { registerHooks } from 'node:module'

// Stryker core imports `typescript` without declaring it. From core's own location that resolves
// only when the repo hoists typescript and pnpm injects its resolver, so point it at ours.
const typescript = import.meta.resolve('typescript')

registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier === 'typescript' ? { url: typescript, shortCircuit: true } : nextResolve(specifier, context),
})

const { StrykerCli } = await import('@stryker-mutator/core')

process.title = 'stryker'
new StrykerCli(process.argv).run()
