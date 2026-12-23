import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cleanupHarness, tempDir } from '../../__tests__/helpers/hook-harness'
import { parseEvent } from '../../event'
import type { Verdict } from '../../verdict'
import { run } from '../edit-protect'

let project = ''
let home = ''
let other = ''

beforeAll(() => {
  // `tempDir` is under `tmpdir()`, which on macOS is `/var/…` → `/private/var/…`: left unresolved on
  // purpose, so every anchored row crosses a realpath difference.
  project = tempDir('protect-project')
  home = tempDir('protect-home')
  other = tempDir('protect-other')

  for (const root of [project, home, other]) mkdirSync(join(root, '.claude', 'hooks'), { recursive: true })
  writeFileSync(join(project, '.claude', 'hooks', 'ik-hook-launcher.mjs'), '')
  writeFileSync(join(project, '.claude', 'settings.json'), '{}')
})

afterAll(() => {
  cleanupHarness()
})

// `path.join` would collapse each `..` before the lane sees it — the very step under test.
const raw = (...parts: string[]): string => {
  return parts.join(sep)
}

const foldsCase = (): boolean => {
  const probe = tempDir('protect-case')

  return existsSync(join(dirname(probe), basename(probe).toUpperCase()))
}

const verdictFor = (filePath: unknown, projectDir: string | null = project): Verdict => {
  const event = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: filePath } })

  return run(parseEvent(event), { lane: 'edit-protect', projectDir }) as Verdict
}

describe('edit-protect: the legacy substring rules (parity)', () => {
  it('blocks the lockfile and .git/, allows everything else', () => {
    expect(verdictFor('pnpm-lock.yaml')).toEqual({
      kind: 'block',
      reason: 'Blocked: pnpm-lock.yaml is a protected file',
    })

    expect(verdictFor('foo/.git/config').kind).toBe('block')
    expect(verdictFor('src/index.ts').kind).toBe('allow')
    // NOT .git/
    expect(verdictFor('.github/workflows/ci.yml').kind).toBe('allow')
    expect(verdictFor('src/.gitignore').kind).toBe('allow')
  })

  it('allows an event with no file_path, as the legacy hook did', () => {
    expect(verdictFor(undefined).kind).toBe('allow')
    expect(verdictFor('').kind).toBe('allow')
  })
})

describe('edit-protect: fails closed where the legacy hook failed open', () => {
  // The legacy hook allowed `{bad`. It is a closed lane now: what it cannot read, it blocks.
  it('blocks a malformed event', () => {
    expect(run(parseEvent('{bad'), { lane: 'edit-protect', projectDir: project })).toEqual({
      kind: 'block',
      reason: 'protect-files: unparseable hook input — failing closed.',
    })
  })

  it('blocks a file_path that is not a string', () => {
    expect(verdictFor(5).kind).toBe('block')
    expect(verdictFor(['pnpm-lock.yaml']).kind).toBe('block')
  })
})

describe('edit-protect: the anchored protected base (AC12)', () => {
  it('blocks an existing and a not-yet-existing file under <project>/.claude/hooks/', () => {
    expect(verdictFor(join(project, '.claude', 'hooks', 'ik-hook-launcher.mjs')).kind).toBe('block')
    expect(verdictFor(join(project, '.claude', 'hooks', 'x.mjs')).kind).toBe('block')
    expect(verdictFor(join(project, '.claude', 'hooks', 'new', 'deep', 'x.mjs')).kind).toBe('block')
  })

  it('blocks a path that walks into the base with `..`, and a relative path from the project root', () => {
    expect(verdictFor(join(project, 'src', '..', '.claude', 'hooks', 'x.mjs')).kind).toBe('block')

    const cwd = process.cwd()

    try {
      process.chdir(project)
      expect(verdictFor('.claude/hooks/x.mjs').kind).toBe('block')
    } finally {
      process.chdir(cwd)
    }
  })

  it('blocks through a /private-prefixed path and through the unresolved one, in both directions', () => {
    const realProject = realpathSync(project)

    expect(verdictFor(join(realProject, '.claude', 'hooks', 'x.mjs'), project).kind).toBe('block')
    expect(verdictFor(join(project, '.claude', 'hooks', 'x.mjs'), realProject).kind).toBe('block')
  })

  it('blocks through a symlinked project dir, on either side', () => {
    const link = join(tempDir('protect-link'), 'project-link')

    symlinkSync(project, link)

    expect(verdictFor(join(link, '.claude', 'hooks', 'x.mjs'), project).kind).toBe('block')
    expect(verdictFor(join(project, '.claude', 'hooks', 'x.mjs'), link).kind).toBe('block')
  })

  it('blocks a symlink elsewhere that points into the base, even a dangling one', () => {
    const linkDir = tempDir('protect-alias')

    symlinkSync(join(project, '.claude', 'hooks'), join(linkDir, 'hooks-alias'))
    symlinkSync(join(project, '.claude', 'hooks', 'not-yet.mjs'), join(linkDir, 'dangling.mjs'))

    expect(verdictFor(join(linkDir, 'hooks-alias', 'x.mjs')).kind).toBe('block')
    expect(verdictFor(join(linkDir, 'dangling.mjs')).kind).toBe('block')
  })

  // macOS volumes are case-insensitive by default: `.Claude/Hooks` IS the protected dir there. On a
  // case-sensitive volume it is another dir, so the row is skipped visibly rather than passed vacuously.
  it.skipIf(!foldsCase())('blocks a case-folded spelling when the filesystem folds case', () => {
    expect(verdictFor(join(project, '.Claude', 'Hooks', 'x.mjs')).kind).toBe('block')
  })

  it('allows ~/.claude/hooks/, another repo, the settings file and a sibling dir sharing the prefix', () => {
    expect(verdictFor(join(home, '.claude', 'hooks', 'x.mjs')).kind).toBe('allow')
    expect(verdictFor(join(other, '.claude', 'hooks', 'x.mjs')).kind).toBe('allow')
    expect(verdictFor(join(project, '.claude', 'settings.json')).kind).toBe('allow')
    expect(verdictFor(join(project, '.claude', 'hooksx', 'x.mjs')).kind).toBe('allow')
  })

  // The kernel follows a symlink first and applies the `..` after it; a lexical collapse first
  // would read `sub/link/../hooks` as `sub/hooks`.
  it('blocks `..` after a symlink that points into .claude/, absolute and relative', () => {
    mkdirSync(join(project, '.claude', 'foo'), { recursive: true })
    mkdirSync(join(project, 'sub'), { recursive: true })
    symlinkSync(join(project, '.claude', 'foo'), join(project, 'sub', 'link'))

    expect(verdictFor(raw(project, 'sub', 'link', '..', 'hooks', 'x.mjs')).kind).toBe('block')

    const cwd = process.cwd()

    try {
      process.chdir(project)
      expect(verdictFor('sub/link/../hooks/x.mjs').kind).toBe('block')
    } finally {
      process.chdir(cwd)
    }
  })

  it('blocks `..` after a symlinked directory that leaves the project and points back in', () => {
    const outside = tempDir('protect-outside')

    mkdirSync(join(outside, 'deep'), { recursive: true })
    symlinkSync(join(project, '.claude'), join(outside, 'deep', 'back'))
    symlinkSync(join(outside, 'deep'), join(project, 'out'))

    expect(verdictFor(raw(project, 'out', 'back', 'hooks', 'x.mjs')).kind).toBe('block')
    // `back/..` is the parent of `<project>/.claude`, i.e. the project itself.
    expect(verdictFor(raw(project, 'out', 'back', '..', '.claude', 'hooks', 'x.mjs')).kind).toBe('block')
    // The kernel reads `out/..` as `outside` (no .claude/hooks there), but a tool that normalises the
    // path first writes `<project>/.claude/hooks/x.mjs`: either reading landing in the base blocks.
    expect(verdictFor(raw(project, 'out', '..', '.claude', 'hooks', 'x.mjs')).kind).toBe('block')
    expect(verdictFor(raw(project, 'out', '..', 'elsewhere', 'x.mjs')).kind).toBe('allow')
  })

  it('returns a verdict for a symlink loop: blocks one inside the project, allows one elsewhere', () => {
    symlinkSync(join(project, 'loop-b'), join(project, 'loop-a'))
    symlinkSync(join(project, 'loop-a'), join(project, 'loop-b'))

    const elsewhere = tempDir('protect-loop')

    symlinkSync(join(elsewhere, 'self'), join(elsewhere, 'self'))

    expect(verdictFor(join(project, 'loop-a', 'x.mjs')).kind).toBe('block')
    expect(verdictFor(join(elsewhere, 'self', 'x.mjs')).kind).toBe('allow')
  })

  it('blocks a path that steps back out of a missing dir into the base', () => {
    expect(verdictFor(raw(project, 'new', '..', '.claude', 'hooks', 'x.mjs')).kind).toBe('block')
    expect(verdictFor(raw(project, 'new', '..', 'out', 'back', 'hooks', 'x.mjs')).kind).toBe('block')
  })

  it('allows a not-yet-existing path outside the project, `..` included', () => {
    expect(verdictFor(raw(other, 'new', 'deep', '..', 'x.ts')).kind).toBe('allow')
    expect(verdictFor(join(project, 'src', 'new', 'x.ts')).kind).toBe('allow')
  })

  it('applies no anchored rule when the harness gave no project dir', () => {
    expect(verdictFor(join(project, '.claude', 'hooks', 'x.mjs'), null).kind).toBe('allow')
  })
})
