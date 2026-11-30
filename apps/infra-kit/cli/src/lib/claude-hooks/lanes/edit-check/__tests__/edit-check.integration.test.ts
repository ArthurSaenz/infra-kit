// The edit-check pipeline against the REAL prettier, eslint and tsc this package installs, in
// throwaway packages. Serial (vitest.config.ts): one case busy-waits a linter past its 15 s budget.
import { existsSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'

import { acquireLock, releaseLock } from '../../../lock'
import { renderOpen } from '../../../verdict'
import { runEditPipeline } from '../pipeline'
import { makeEditFixture } from './helpers/edit-fixture'
import type { EditFixture, EditFixtureOptions } from './helpers/edit-fixture'

const fixtures: EditFixture[] = []

const lintPackage = (source: string, options: EditFixtureOptions): EditFixture => {
  const made = makeEditFixture(source, { tools: ['prettier', 'eslint'], ...options })

  fixtures.push(made)

  return made
}

afterEach(() => {
  for (const made of fixtures.splice(0)) made.cleanup()
})

const check = (pkg: EditFixture): ReturnType<typeof renderOpen> => {
  return renderOpen(runEditPipeline(pkg.file, { projectDir: pkg.pkgDir }))
}

// No TS parser, so a throwaway package needs no parser dependency.
const FLAT_CONFIG_UNUSED_ERROR = `export default [
  { files: ['**/*.js'], rules: { 'no-unused-vars': 'error' } },
];
`

const FLAT_CONFIG_UNUSED_WARN = `export default [
  { files: ['**/*.js'], rules: { 'no-unused-vars': 'warn' } },
];
`

// eslint --fix collapses the arrow to one line, prettier splits it to three, so everything below
// shifts by two. With stage 3b the symbol reports at line 4; without it at line 2, `  return 1`.
const FLAT_CONFIG_ARROW_BODY = `export default [
  {
    files: ['**/*.js'],
    rules: { 'no-unused-vars': 'error', 'arrow-body-style': ['error', 'always'] },
  },
];
`

// A fix that rewrites the identifier to itself: eslint applies it, sees no change, stops — so the
// message survives --fix still carrying `fix`. Exactly what survivedStage2 must exclude.
// arrow-body-style supplies the reflow that makes stage 3b run at all.
const FLAT_CONFIG_FIXABLE_BUT_UNFIXED = `const alwaysFixable = {
  meta: { fixable: 'code' },
  create(context) {
    return {
      Identifier(node) {
        if (node.name === 'probeSymbol') {
          context.report({
            node,
            message: 'probe rule always reports',
            fix: (fixer) => fixer.replaceText(node, 'probeSymbol'),
          });
        }
      },
    };
  },
};

export default [
  {
    files: ['**/*.js'],
    plugins: { probe: { rules: { always: alwaysFixable } } },
    rules: { 'probe/always': 'error', 'arrow-body-style': ['error', 'always'] },
  },
];
`

// `probe/hang` busy-waits only past 4 lines, so it is quiet before the reflow and hangs after: a
// stage-3b-only failure with stage 2 clean, which nothing else produces.
const FLAT_CONFIG_HANG_AFTER_REFLOW = `const hangOnBigFiles = {
  create(context) {
    return {
      Program() {
        if (context.sourceCode.lines.length >= 4) {
          const end = Date.now() + 25000;
          while (Date.now() < end) { /* busy-wait past the 15s stage budget */ }
        }
      },
    };
  },
};

export default [
  {
    files: ['**/*.js'],
    plugins: { probe: { rules: { hang: hangOnBigFiles } } },
    rules: {
      'probe/hang': 'error',
      'no-unused-vars': 'error',
      'arrow-body-style': ['error', 'always'],
    },
  },
];
`

describe('edit-check lint feedback (integration)', { timeout: 60_000 }, () => {
  // The defect this pipeline exists to close: eslint findings used to reach nobody at all.
  it('reports a no-unused-vars error to the agent', () => {
    const output = check(lintPackage('const foo = 1\n', { eslintConfig: FLAT_CONFIG_UNUSED_ERROR, fileName: 'src.js' }))

    expect(output.exitCode, 'a lint error must exit 2 so stderr reaches Claude').toBe(2)
    expect(output.stderr, 'the RULE ID makes it fixable').toMatch(/no-unused-vars/)
    expect(output.stderr).toMatch(/1:7/)
    expect(output.stdout, 'no user-only systemMessage JSON').toBe('')
  })

  // `--quiet` matches CI. A hook stricter than the build teaches the agent to distrust the report.
  it('does not report warnings', () => {
    const output = check(lintPackage('const foo = 1\n', { eslintConfig: FLAT_CONFIG_UNUSED_WARN, fileName: 'src.js' }))

    expect(output).toEqual({ stdout: '', stderr: '', exitCode: 0 })
  })

  it('keeps line numbers valid across a prettier reflow', () => {
    const pkg = lintPackage('const f = () => 1\nconst unusedProbeValue = 2\n', {
      eslintConfig: FLAT_CONFIG_ARROW_BODY,
      fileName: 'src.js',
    })

    const output = check(pkg)

    expect(output.exitCode).toBe(2)

    const reported = output.stderr
      .split('\n')
      .find((line) => {
        return line.includes("error  'unusedProbeValue'")
      })
      ?.trim()
      .split(':')[0]

    expect(reported, `expected a reported position for the unused symbol, got:\n${output.stderr}`).toBeDefined()

    const finalLines = readFileSync(pkg.file, 'utf8').split('\n')

    // A pre-reflow coordinate points two lines up, at the arrow body prettier just expanded.
    expect(finalLines[Number(reported) - 1]).toMatch(/unusedProbeValue/)
    // Guards the fixture: with no reflow left to survive, the assertion above tests nothing.
    expect(finalLines.length).toBeGreaterThanOrEqual(4)
  })

  // "Fixable" alone cannot mean "eslint fixed it and prettier put it back".
  it('does not blame prettier for a fixable rule that --fix could not resolve', () => {
    const pkg = lintPackage('const f = () => 1\nconst probeSymbol = 2\nexport { probeSymbol }\n', {
      eslintConfig: FLAT_CONFIG_FIXABLE_BUT_UNFIXED,
      fileName: 'src.js',
    })

    const output = check(pkg)

    expect(output.exitCode).toBe(2)
    expect(output.stderr, 'precondition: the fixable-but-unfixed rule is reported').toMatch(/probe\/always/)
    expect(output.stderr).not.toMatch(/prettier\/eslint conflict/)
    // Without a reflow, stage 3b never runs and this passes vacuously.
    expect(readFileSync(pkg.file, 'utf8').split('\n').length).toBeGreaterThanOrEqual(5)
  })

  // It used to print "inconclusive" AND the stale coordinates together.
  it('drops the stale coordinates when the stage-3b re-lint times out', { timeout: 90_000 }, () => {
    const output = check(
      lintPackage('const f = () => 1\nconst unusedProbeValue = 2\n', {
        eslintConfig: FLAT_CONFIG_HANG_AFTER_REFLOW,
        fileName: 'src.js',
      }),
    )

    expect(output.stderr).toMatch(/inconclusive/)
    // Stage 2 said 2:7, and after the reflow line 2 is `  return 1`.
    expect(output.stderr).not.toMatch(/^ *\d+:\d+ +error/m)
    // The findings were real — only their positions died. Keep the rule names.
    expect(output.stderr).toMatch(/no-unused-vars/)
  })

  // No flat config is a normal state, not a failure — the one status-2 case that emits nothing.
  it('is silent without an eslint config', () => {
    expect(check(lintPackage('const foo = 1\n', { fileName: 'src.js' }))).toEqual({
      stdout: '',
      stderr: '',
      exitCode: 0,
    })
  })

  it('reports an eslint fatal error as one substantive line, not a blank', () => {
    const output = check(
      lintPackage('const foo = 1\n', {
        eslintConfig: "import 'node:nonexistent-module-for-fixture';\nexport default [];\n",
        fileName: 'src.js',
      }),
    )

    expect(output.exitCode, 'the agent must hear that its linter is broken').toBe(2)
    expect(output.stderr, 'labelled as a TOOL failure').toMatch(/ESLint failed to run/)
    expect(output.stderr).not.toMatch(/Oops! Something went wrong/)

    const body = (output.stderr.split('ESLint failed to run:')[1] ?? '').trim()

    expect(body.length).toBeGreaterThan(0)
    expect(body.length, 'capped at ~300 chars').toBeLessThanOrEqual(320)
  })

  // Unlabelled, the agent fixes it after every edit and prettier re-breaks it every time.
  it('labels a prettier/eslint conflict not-agent-fixable', () => {
    const output = check(
      lintPackage('const foo = 1;\nexport default foo;\n', {
        eslintConfig: "export default [\n  { files: ['**/*.js'], rules: { semi: ['error', 'never'] } },\n];\n",
        prettierConfig: JSON.stringify({ semi: true }),
        fileName: 'src.js',
      }),
    )

    expect(output.exitCode).toBe(2)
    expect(output.stderr).toMatch(/not agent-fixable/)
    expect(output.stderr).toMatch(/Fix the config, not the file/)
    expect(output.stderr).toMatch(/semi/)
  })

  it('skips the lint stage for a file the extension gate excludes', () => {
    const pkg = lintPackage('# not code\n', { eslintConfig: FLAT_CONFIG_UNUSED_ERROR, fileName: 'notes.md' })

    expect(check(pkg)).toEqual({ stdout: '', stderr: '', exitCode: 0 })
    expect(existsSync(pkg.file)).toBe(true)
  })
})

describe('edit-check write safety (integration)', () => {
  // Losing the lock skips EVERYTHING, prettier included: two whole-file rewrites interleaving on one
  // path can truncate each other. The skip must also be AUDIBLE — silence reads as a clean check.
  it('skips every stage while the lock is held externally, and says so', { timeout: 60_000 }, () => {
    // Both badly formatted and type-broken, so prettier and tsc would each certainly act.
    const original = 'export const    x:number   =   "not a number"\n'
    const pkg = makeEditFixture(original, { tools: ['prettier', 'tsc'], tsconfig: true })

    fixtures.push(pkg)
    const held = acquireLock(pkg.pkgDir, { waitMs: 0, staleMs: 120_000 })

    expect(held, 'precondition: the test holds the package lock').not.toBeNull()

    try {
      // Injected, not the env seam: a short wait so the test does not sit through the real 8 s.
      const output = renderOpen(runEditPipeline(pkg.file, { projectDir: pkg.pkgDir, waitMs: 200 }))

      expect(output.exitCode, 'a contended edit must not block').toBe(0)
      expect(output.stdout).toMatch(/SKIPPED/)
      // The CHANNEL: stderr is dropped on exit 0, so only additionalContext reaches the model.
      expect(output.stdout).toMatch(/"hookEventName":\s*"PostToolUse"/)
      expect(output.stdout).toMatch(/additionalContext/)
      expect(output.stderr).toBe('')
      expect(readFileSync(pkg.file, 'utf8'), 'THE BYTES MUST BE UNTOUCHED').toBe(original)
    } finally {
      releaseLock(held)
    }
  })
})
