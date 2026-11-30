// Every guarded literal of the deploy lane must be named by at least one test command.
//
// WHAT THIS PINS, AND WHAT IT DOES NOT. It pins PRESENCE, not path-exercise: it proves a literal is
// mentioned, not that the mentioning row would fail if the literal were deleted. Those differ — the
// `stdbuf + wrapper` row named `stdbuf` while testing nothing about it, because the wrapper scan
// denied the command with `stdbuf` removed from the set.
//
// It exists for the drift mode that actually happens: someone adds `oksh` to SHELL_WRAPPERS and
// forgets the row. Path-exercise is mutation testing — `mutate:deploy`, run in publish.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  BARE_PREFIX_FAILS_CLOSED,
  GH_HEAD,
  GUARDED_TOOLS,
  INFRA_KIT_HEADS,
  PREFIX_COMMANDS,
  SHELL_WRAPPERS,
} from '../bash-deploy'

const SUITE = readFileSync(resolve(import.meta.dirname, 'bash-deploy.test.ts'), 'utf8')

// The suite's own text minus its comments: a literal named only in a comment is not tested.
// Trailing `//` is stripped too, not just whole-line — otherwise a member could be "covered" by the
// prose of the very row that explains why it is hard to cover.
const SUITE_CODE = SUITE.split('\n')
  .filter((line) => {
    return !/^\s*\/\//.test(line)
  })
  .map((line) => {
    return line.replace(/\s\/\/.*$/, '')
  })
  .join('\n')

// `\b` would accept `builtin` inside `builtins`; the boundary class is the shell-token boundary.
const SHELL_BOUNDARY_BEFORE = String.raw`(^|[\s"'\`/|])`
const SHELL_BOUNDARY_AFTER = String.raw`(\s|["'\`]|$)`

const named = (token: string): boolean => {
  const literal = token.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

  return new RegExp(`${SHELL_BOUNDARY_BEFORE}${literal}${SHELL_BOUNDARY_AFTER}`, 'm').test(SUITE_CODE)
}

const SETS: Record<string, ReadonlySet<string>> = {
  SHELL_WRAPPERS,
  PREFIX_COMMANDS,
  BARE_PREFIX_FAILS_CLOSED,
  GUARDED_TOOLS,
  'dispatch heads': new Set([GH_HEAD, ...INFRA_KIT_HEADS]),
}

describe('bash-deploy literal coverage', () => {
  it.each(Object.keys(SETS))('names every %s member in a test command', (set) => {
    const missing = [...SETS[set]!].filter((member) => {
      return !named(member)
    })

    expect(
      missing,
      `${set} members with no test command naming them. Deleting one of these from the lane may leave the ` +
        `suite green — add a BLOCKED row that exercises it WITHOUT a shell wrapper present, or the wrapper ` +
        `scan will deny it either way.`,
    ).toEqual([])
  })

  // Guards the check above: if the sets come back empty, every assertion passes vacuously.
  it('reads non-trivial sets, so the assertions above are not vacuous', () => {
    expect(SHELL_WRAPPERS.size).toBeGreaterThanOrEqual(8)
    expect(PREFIX_COMMANDS.size).toBeGreaterThanOrEqual(15)
    expect(BARE_PREFIX_FAILS_CLOSED.size).toBeGreaterThanOrEqual(10)
    expect(GUARDED_TOOLS.size).toBeGreaterThanOrEqual(3)
    expect(SETS['dispatch heads']!.size).toBeGreaterThanOrEqual(8)
    expect(SUITE_CODE.length).toBeGreaterThan(1000)
  })
})
