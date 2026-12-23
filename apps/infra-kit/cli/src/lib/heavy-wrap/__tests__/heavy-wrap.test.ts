import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  HEAVY_TASKS,
  hasWrap,
  matchesNoOpScript,
  needsHeavyWrap,
  replaceScriptValue,
  unwrappedHeavyTasks,
  wrapHeavyScripts,
  wrapScript,
} from '../heavy-wrap'

const BIN = path.join(import.meta.dirname, '..', '..', '..', '..', 'bin', 'ik-heavy.mjs')

let workDir: string
let binDir: string

beforeAll(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-wrap-')))
  binDir = path.join(workDir, 'bin')
  fs.mkdirSync(binDir)
  // The real bin, found on PATH the way pnpm finds the workspace shim. `CI=1` makes it run at once.
  fs.symlinkSync(BIN, path.join(binDir, 'ik-heavy'))
  fs.writeFileSync(path.join(workDir, 'print.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
})

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true })
})

/**
 * Run a script the way pnpm does: the extra arguments are appended to the script text, already quoted,
 * and the line goes to `sh -c`.
 */
const runLikePnpm = (script: string, appended: string): string => {
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- the test drives the POSIX shell pnpm uses
  return execFileSync('sh', ['-c', `${script} ${appended}`], {
    cwd: workDir,
    encoding: 'utf-8',
    env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, CI: '1', GREETING: 'hi there' },
  })
}

describe('hEAVY_TASKS', () => {
  it('lists the four heavy scripts', () => {
    expect(HEAVY_TASKS).toEqual(['test', 'ts-check', 'eslint-check', 'build'])
  })
})

describe('matchesNoOpScript', () => {
  it.each([
    'echo skip',
    'true',
    'exit 0',
    'echo no tests here, see ./docs',
    '',
    "echo 'skip'",
    "echo 'consumed from source, nothing to build'",
    "echo 'a; b && c | d'",
  ])('exempts %j', (script) => {
    expect(matchesNoOpScript(script)).toBe(true)
    expect(needsHeavyWrap(script)).toBe(false)
  })

  it.each([
    'echo x && tsc',
    'true; vitest run',
    'echo x & tsc',
    'echo `tsc`',
    'echo $(tsc)',
    'echo x || tsc',
    'echo x | tsc',
    'echo x > out',
    'echo x\ntsc',
    'echoes',
    'tsc',
    "echo 'x' && tsc",
    "echo 'x'; tsc",
    "echo 'unterminated && tsc",
    'echo "$(tsc)"',
    'echo "skip"',
  ])('wraps %j', (script) => {
    expect(matchesNoOpScript(script)).toBe(false)
    expect(needsHeavyWrap(script)).toBe(true)
  })
})

describe('wrapScript', () => {
  it('prefixes a simple command', () => {
    expect(wrapScript('pnpm exec vitest run --reporter=minimal')).toBe(
      'ik-heavy -- pnpm exec vitest run --reporter=minimal',
    )
  })

  it('runs a compound script through sh -c with "$@" for the appended arguments', () => {
    expect(wrapScript('rm -rf dist && node ./build.js')).toBe(
      `ik-heavy -- sh -c 'rm -rf dist && node ./build.js "$@"' sh`,
    )
  })

  it('treats a leading VAR=value assignment as compound', () => {
    expect(wrapScript('NODE_ENV=test vitest run')).toBe(`ik-heavy -- sh -c 'NODE_ENV=test vitest run "$@"' sh`)
  })

  it("escapes an inner single quote as '\\''", () => {
    expect(wrapScript("echo 'a b' && tsc")).toBe(`ik-heavy -- sh -c 'echo '\\''a b'\\'' && tsc "$@"' sh`)
  })

  it('leaves a script already in the bin form untouched', () => {
    const wrapped = `ik-heavy -- sh -c 'tsc && vitest "$@"' sh`

    expect(hasWrap(wrapped)).toBe(true)
    expect(wrapScript(wrapped)).toBe(wrapped)
    expect(wrapScript(wrapScript('tsc --noEmit'))).toBe('ik-heavy -- tsc --noEmit')
  })

  it.each(['ik heavy -- ', 'infra-kit heavy -- '])(
    'normalises a hand-written %j prefix without double-wrapping',
    (prefix) => {
      expect(hasWrap(`${prefix}tsc --noEmit`)).toBe(false)
      expect(needsHeavyWrap(`${prefix}tsc --noEmit`)).toBe(true)
      expect(wrapScript(`${prefix}tsc --noEmit`)).toBe('ik-heavy -- tsc --noEmit')
      expect(wrapScript(`${prefix}tsc && vitest`)).toBe('ik-heavy -- tsc && vitest')
    },
  )
})

describe('wrapped scripts run with the real bin', () => {
  const APPENDED = `--grep 'a b' "x'y"`

  it.each([
    ['simple', 'node ./print.mjs --first'],
    ['compound', 'true && node ./print.mjs --first'],
    [
      'quotes, $VAR, double quotes, backslashes',
      `node ./print.mjs 'it'"'"'s' "$GREETING" "say \\"hi\\"" back\\\\slash`,
    ],
  ])('%s: the wrapped form prints what the plain script prints, appended arguments included', (_label, script) => {
    const plain = runLikePnpm(script, APPENDED)
    const wrapped = runLikePnpm(wrapScript(script), APPENDED)

    expect(JSON.parse(plain)).toContain('a b')
    expect(JSON.parse(plain)).toContain("x'y")
    expect(wrapped).toBe(plain)
  })

  it('survives the JSON round trip: decode, wrap, encode, decode, run', () => {
    const script = `node ./print.mjs 'single' "$GREETING" "dq \\"in\\"" b\\\\s && node ./print.mjs tail`
    const text = JSON.stringify({ scripts: { test: script } }, null, 2)

    const { text: next } = wrapHeavyScripts(text)
    const decoded = (JSON.parse(next) as { scripts: { test: string } }).scripts.test

    expect(decoded).toBe(wrapScript(script))
    expect(runLikePnpm(decoded, APPENDED)).toBe(runLikePnpm(script, APPENDED))
  })
})

describe('replaceScriptValue', () => {
  // Tabs, CRLF, spaces around colons, an escaped value elsewhere, and a nested `scripts` that must not match.
  const ODD =
    '{\r\n\t"name" :\t"odd",\r\n  "config": { "scripts": { "build": "nested" } },\r\n' +
    '  "scripts"  :  {\r\n\t"lint":"eslint \\u0041 .",\r\n    "build"   :   "tsc -b",\r\n' +
    '  "tail": [1, {"build": "x"}] }  ,\r\n "after": true\r\n}\r\n'

  it('replaces only the value span of the top-level scripts key', () => {
    const next = replaceScriptValue(ODD, 'build', 'ik-heavy -- tsc -b')

    expect(next).toBe(ODD.replace('"tsc -b"', '"ik-heavy -- tsc -b"'))
    expect(next).toContain('"eslint \\u0041 ."')
    expect(next).toContain('{ "build": "nested" }')
  })

  it('writes the value through JSON.stringify', () => {
    const value = `ik-heavy -- sh -c 'a "b" \\c "$@"' sh`
    const next = replaceScriptValue(ODD, 'build', value)

    expect(next).toContain(JSON.stringify(value))
    expect((JSON.parse(next) as { scripts: { build: string } }).scripts.build).toBe(value)
  })

  it('refuses a key that occurs twice in scripts', () => {
    expect(() => {
      return replaceScriptValue('{"scripts":{"build":"a","build":"b"}}', 'build', 'x')
    }).toThrow('"build" occurs 2 times in package.json scripts, expected exactly once')
  })

  it('refuses a missing key and a non-string value', () => {
    expect(() => {
      return replaceScriptValue('{"scripts":{}}', 'build', 'x')
    }).toThrow('occurs 0 times')

    expect(() => {
      return replaceScriptValue('{"scripts":{"build":1}}', 'build', 'x')
    }).toThrow('is not a string')
  })
})

describe('wrapHeavyScripts', () => {
  it('wraps every heavy task that needs it and nothing else', () => {
    const text = `${JSON.stringify(
      {
        scripts: {
          build: 'rm -rf dist && node ./build.js',
          test: 'echo skip',
          'ts-check': 'ik-heavy -- tsc --noEmit',
          'eslint-check': 'ik heavy -- eslint .',
          'prettier-check': 'prettier --check .',
        },
      },
      null,
      2,
    )}\n`

    const { text: next, wrapped } = wrapHeavyScripts(text)

    expect(wrapped).toEqual(['eslint-check', 'build'])

    expect(JSON.parse(next)).toEqual({
      scripts: {
        build: `ik-heavy -- sh -c 'rm -rf dist && node ./build.js "$@"' sh`,
        test: 'echo skip',
        'ts-check': 'ik-heavy -- tsc --noEmit',
        'eslint-check': 'ik-heavy -- eslint .',
        'prettier-check': 'prettier --check .',
      },
    })

    expect(unwrappedHeavyTasks(JSON.parse(next).scripts)).toEqual([])
    expect(wrapHeavyScripts(next)).toEqual({ text: next, wrapped: [] })
  })
})
