// The edit-check lane's gating and its tsc stage, run in-process against throwaway packages. The
// lint and lock cases that need the whole toolchain live in edit-check.integration.test.ts.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { parseEvent } from '../../../event'
import { LANE_TABLE, ownedHooksBlock } from '../../../lane-table'
import { renderOpen } from '../../../verdict'
import { run } from '../../edit-check'
import { findPackageDir, runEditPipeline } from '../pipeline'
import { makeEditFixture } from './helpers/edit-fixture'
import type { EditFixture } from './helpers/edit-fixture'

const CLI_ROOT = resolve(import.meta.dirname, '../../../../../..')

const fixtures: EditFixture[] = []

const fixture = (...args: Parameters<typeof makeEditFixture>): EditFixture => {
  const made = makeEditFixture(...args)

  fixtures.push(made)

  return made
}

afterEach(() => {
  for (const made of fixtures.splice(0)) made.cleanup()
})

const editEvent = (filePath: string): ReturnType<typeof parseEvent> => {
  return parseEvent(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: filePath } }))
}

describe('edit-check gating', () => {
  // A non-matching path must allow with no output and never spawn anything.
  it('no-ops on a non-matching file', async () => {
    const verdict = await run(editEvent('README.md'), { lane: 'edit-check', projectDir: null })

    expect(renderOpen(verdict)).toEqual({ stdout: '', stderr: '', exitCode: 0 })
  })

  // Only for a path outside the repo: silence in general was the old defect, not a feature.
  it('is silent for a path outside any package', async () => {
    const verdict = await run(editEvent('/nonexistent/deep/x.ts'), { lane: 'edit-check', projectDir: null })

    expect(renderOpen(verdict)).toEqual({ stdout: '', stderr: '', exitCode: 0 })
  })

  // The edit already happened; our own parse failure is not the agent's problem.
  it('allows a malformed event and an event without a file path', async () => {
    expect(await run(parseEvent('{bad'), { lane: 'edit-check', projectDir: null })).toEqual({ kind: 'allow' })

    expect(await run(parseEvent('{"tool_name":"Write"}'), { lane: 'edit-check', projectDir: null })).toEqual({
      kind: 'allow',
    })
  })

  // No config and no tool above the file, so every stage skips: the successor of the legacy
  // "repo-root file emits nothing" case, which leaned on the repo's `.prettierignore`.
  it('emits nothing where the package has no configs and no tools', () => {
    const pkg = fixture('export const x = 1\n', { fileName: 'tmp-root-file.mjs' })

    expect(runEditPipeline(pkg.file, { projectDir: pkg.pkgDir })).toEqual({ kind: 'allow' })
  })
})

describe('edit-check registration (successors of the legacy settings readers)', () => {
  // Matching PostToolUse hooks run in PARALLEL, so separate entries race by construction.
  it('declares one non-async Edit|Write PostToolUse entry', () => {
    const lanes = LANE_TABLE.filter((spec) => {
      return spec.event === 'PostToolUse' && spec.matcher === 'Edit|Write'
    })

    expect(
      lanes.map((spec) => {
        return spec.name
      }),
    ).toEqual(['edit-check'])

    const groups = (ownedHooksBlock().PostToolUse ?? []).filter((group) => {
      return group.matcher === 'Edit|Write'
    })

    expect(groups).toHaveLength(1)
    // An async hook lands a turn late, describing bytes that may no longer be on disk.
    for (const hook of groups[0]!.hooks) expect(hook).not.toHaveProperty('async')
  })

  // A substring regex, so `Edit|Write` also catches `MultiEdit` — hence no separate entry.
  it('the Edit|Write matcher still catches MultiEdit', () => {
    const spec = LANE_TABLE.find((candidate) => {
      return candidate.name === 'edit-check'
    })!

    expect('MultiEdit').toMatch(new RegExp(spec.matcher!))
  })
})

describe('findPackageDir', () => {
  it('returns the nearest ancestor holding a package.json', () => {
    const result = findPackageDir(join(CLI_ROOT, 'src', 'lib', 'claude-hooks', 'lock.ts'), null)

    expect(result).toBe(CLI_ROOT)
    expect(existsSync(join(result!, 'package.json'))).toBe(true)
  })

  it('returns null for a path outside any package', () => {
    expect(findPackageDir('/nonexistent/deep/x.ts', null)).toBeNull()
  })

  it('stops at the project dir', () => {
    const pkg = fixture('x\n')
    const nested = join(pkg.pkgDir, 'a', 'b')

    mkdirSync(nested, { recursive: true })

    expect(findPackageDir(join(nested, 'x.ts'), join(pkg.pkgDir, 'a'))).toBeNull()
    expect(findPackageDir(join(nested, 'x.ts'), pkg.pkgDir)).toBe(pkg.pkgDir)
  })
})

describe('edit-check tsc stage', () => {
  // Two properties: type errors reach Claude via exit 2 + stderr, and the run is incremental.
  it('surfaces type errors (exit 2 + stderr) and is incremental; a clean file is silent', { timeout: 60_000 }, () => {
    const bad = fixture('export const x: number = "not a number";\n', { tools: ['tsc'], tsconfig: true })
    const output = renderOpen(runEditPipeline(bad.file, { projectDir: bad.pkgDir }))

    expect(output.exitCode, 'type error must exit 2 (feeds stderr to Claude)').toBe(2)
    expect(output.stderr).toMatch(/TS2322|not assignable/)
    expect(output.stdout, 'no user-only systemMessage JSON').toBe('')
    expect(existsSync(join(bad.pkgDir, 'node_modules', '.cache', 'hook-tsc.tsbuildinfo'))).toBe(true)

    const good = fixture('export const x: number = 42;\n', { tools: ['tsc'], tsconfig: true })

    expect(renderOpen(runEditPipeline(good.file, { projectDir: good.pkgDir }))).toEqual({
      stdout: '',
      stderr: '',
      exitCode: 0,
    })
  })

  // tsc checks the WHOLE program, so filtering diagnostics to the edited file would drop the error
  // the agent just caused elsewhere.
  it('reports a diagnostic in a non-edited file', { timeout: 60_000 }, () => {
    const pkg = fixture('export const value: number = 1;\n', { tools: ['tsc'], tsconfig: true })

    writeFileSync(join(pkg.pkgDir, 'other.ts'), 'export const broken: number = "nope";\n')
    const verdict = runEditPipeline(pkg.file, { projectDir: pkg.pkgDir })

    expect(verdict.kind).toBe('block')
    expect(renderOpen(verdict).stderr).toMatch(/other\.ts/)
    expect(renderOpen(verdict).stderr).toMatch(/TS2322|not assignable/)
  })

  // A package with a tsconfig but no tsc is a desynced install; silence would hide it.
  it('names a missing tsc as a tool failure', () => {
    const pkg = fixture('export const x = 1\n', { tsconfig: true })
    const verdict = runEditPipeline(pkg.file, { projectDir: pkg.pkgDir })

    expect(verdict).toMatchObject({ kind: 'block' })
    expect(renderOpen(verdict).stderr).toContain('TypeScript failed to run:')
    expect(renderOpen(verdict).stderr).toContain('tsc binary not found')
  })
})
