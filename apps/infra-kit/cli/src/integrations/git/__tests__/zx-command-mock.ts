import { vi } from 'vitest'

/** What a mocked command answers. `throws` rejects outright; a non-zero `exitCode` depends on `nothrow`. */
export interface FakeCommandResult {
  stdout?: string
  stderr?: string
  exitCode?: number
  throws?: unknown
}

/** The `$({ … })` options of one call; empty for a bare `` $`…` ``. */
export interface FakeCommandOptions {
  cwd?: string
  quiet?: boolean
  nothrow?: boolean
  [option: string]: unknown
}

/** Given the fully interpolated command line and the call's options, decide what it answers. */
export type CommandResponder = (command: string, options: FakeCommandOptions) => FakeCommandResult

/** zx joins an array value with spaces, one argument per element; `String(value)` would give commas. */
const interpolate = (value: unknown): string => {
  return Array.isArray(value) ? value.join(' ') : String(value)
}

/**
 * A `vi.mock('zx')` factory body whose `$` honours `nothrow` and the `$({ … })` options form.
 *
 * Both properties are load-bearing rather than convenience. Production code calls `$` as
 * `` $`cmd` `` *and* as `` $({ quiet: true })`cmd` ``, so an options-blind mock treats the options
 * object as a command. And a mock that resolves every non-zero exit regardless of `nothrow` cannot
 * distinguish "the command failed and we chose to tolerate it" from "the command failed and the
 * call rejects" — which makes any test about a tolerated failure pass even after `nothrow` is
 * deleted from the code it is guarding.
 *
 * Command answers stay with the test: pass a `respond` callback, which is also the place to record
 * invocations.
 *
 * @example
 * vi.mock('zx', async (importOriginal) => {
 *   const actual = await importOriginal<typeof import('zx')>()
 *   return { ...actual, $: zxCommandMock((command) => (command.includes('git status') ? { stdout: '' } : {})) }
 * })
 */
export const zxCommandMock = (respond: CommandResponder) => {
  const run = (strings: TemplateStringsArray, values: unknown[], options: FakeCommandOptions) => {
    const command = strings
      .reduce((acc, part, index) => {
        return acc + part + (index < values.length ? interpolate(values[index]) : '')
      }, '')
      .trim()

    const result = respond(command, options)

    if (result.throws !== undefined) return Promise.reject(result.throws)

    const exitCode = result.exitCode ?? 0

    if (exitCode !== 0 && !options.nothrow) return Promise.reject(new Error(`command exited ${exitCode}: ${command}`))

    return Promise.resolve({ stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode })
  }

  return vi.fn((first: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
    if (!Array.isArray(first)) {
      return (strings: TemplateStringsArray, ...innerValues: unknown[]) => {
        return run(strings, innerValues, first as FakeCommandOptions)
      }
    }

    return run(first as TemplateStringsArray, values, {})
  })
}
