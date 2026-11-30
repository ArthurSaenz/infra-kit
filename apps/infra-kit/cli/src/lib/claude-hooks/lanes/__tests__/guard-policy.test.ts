// The over-blocking policy, made executable. The deploy lane treats a false deny as correct, the
// advisory lane as a defect — holding both with no boundary is what denied `pnpm exec rg deliver src/`.
// I1: over-blocking is fine when the matched string has one purpose, not when it is vocabulary.
// I2: a last-resort catch-all must not be nested in a conditional arm.
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

import { decideCommand } from '../bash-deploy'

// Absolute, not `git` off PATH (sonarjs/no-os-command-from-path), as in the git-flow tests.
const GIT_BIN = '/usr/bin/git'

const REPO_ROOT = spawnSync(GIT_BIN, ['rev-parse', '--show-toplevel'], {
  cwd: import.meta.dirname,
  encoding: 'utf8',
}).stdout.trim()

// SELF-REFERENCE IS NOT VOCABULARY: the guard, its tests and documents about it all name the
// strings it matches, and counting those stops the rule discriminating at all. Not `:!*.md` — a
// guarded token in an ordinary README is exactly the evidence this wants.
const EXCLUDED = [
  ':!.claude/hooks',
  ':!.omc',
  ':!docs',
  ':!CLAUDE.md',
  ':!apps/infra-kit/cli/src/lib/claude-hooks',
  ':!scripts/claude-hooks',
]

// Tracked files only, so an untracked scratch file cannot flip the verdict.
const ordinarySourceMatches = (pattern: string): string[] => {
  const result = spawnSync(GIT_BIN, ['grep', '--no-color', '-I', '-n', '-F', '-e', pattern, '--', '.', ...EXCLUDED], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })

  // git grep exits 1 for "no matches", which is the answer here, not a failure.
  if (result.status === 1) return []
  expect(result.status, `git grep failed for ${pattern}: ${result.stderr}`).toBe(0)

  return result.stdout.split('\n').filter(Boolean)
}

describe('guard policy', () => {
  // One purpose: assembling this path has one outcome, so denying a read-only command containing it
  // costs nothing anybody wanted.
  it('i1: the dispatch endpoint is not ordinary vocabulary — over-blocking on it is allowed', () => {
    expect(
      ordinarySourceMatches('/dispatches'),
      '`/dispatches` appears in ordinary source, so it is vocabulary and the guard must NOT match it unconditionally',
    ).toEqual([])
  })

  // The counter-case. Asserts the MEASUREMENT, not the fix: if `deliver` stops appearing in ordinary
  // source the premise changed and checkInfraKit's conjunction can be revisited.
  it('i1: `deliver` IS ordinary vocabulary — so the bare token may not deny on its own', () => {
    expect(
      ordinarySourceMatches('deliver').length,
      'premise of the C3 conjunction: `deliver` was measured as ordinary vocabulary in this repo. ' +
        'If this now finds nothing, re-derive the policy rather than loosening the guard.',
    ).toBeGreaterThan(0)
  })

  it('i2: the dispatch endpoint is denied with no shell wrapper present', () => {
    const verdict = decideCommand('curl -X POST https://api.github.com/repos/o/r/actions/workflows/w.yml/dispatches')

    expect(verdict).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/^BLOCKED by deploy guard:/) })
  })
})
