import { unwrappedHeavyTasks, wrapScript } from 'src/lib/heavy-wrap'

import type { PackageCheck } from '../types'

/**
 * One `fail` per heavy task (`test`, `ts-check`, `eslint-check`, `build`) that runs outside a machine-wide
 * heavy slot. A compliant package adds no row. The message names the script, the value the fix writes and
 * the command that writes it.
 *
 * @example
 * checkHeavyWrap('@ws/lib', { test: 'vitest run' })
 * // => [{ name: 'heavy-wrap:test', status: 'fail', message: '@ws/lib "test" runs outside a heavy slot …' }]
 */
export const checkHeavyWrap = (packageName: string, scripts: Readonly<Record<string, unknown>>): PackageCheck[] => {
  return unwrappedHeavyTasks(scripts).map((task) => {
    const wrapped = wrapScript(scripts[task] as string)

    return {
      name: `heavy-wrap:${task}`,
      status: 'fail',
      message: `${packageName} "${task}" runs outside a heavy slot; expected ${JSON.stringify(wrapped)} — run: infra-kit audit --fix --all`,
    }
  })
}
