// EVERY FIXTURE IS LITERAL CAPTURED OUTPUT unless labelled CONSTRUCTED at its site: the
// missing-config regex once shipped broken because it was written against remembered wording rather
// than what ESLint prints.
import { describe, expect, it } from 'vitest'

import { extractToolError, formatReport, hasMissingConfig, parseEslintJson, splitTscBlocks } from '../lint-report'

describe('parseEslintJson', () => {
  it('parseEslintJson tolerates the real status-2 case and other non-JSON', () => {
    // On status 2 ESLint writes NOTHING to stdout, and a throw would lose the whole report.
    expect(parseEslintJson('')).toEqual({ errors: 0, messages: [] })
    expect(parseEslintJson('Oops! Something went wrong')).toEqual({ errors: 0, messages: [] })
    expect(parseEslintJson('{"not":"an array"}')).toEqual({ errors: 0, messages: [] })
  })

  // THE REGRESSION THIS PINS: pnpm's catalog resolution prints to STDOUT ahead of the array, so a
  // strict parse throws. Every synthetic test passed — a temp package has no catalog to resolve.
  it('parseEslintJson finds the payload behind a non-JSON stdout preamble', () => {
    const captured = `Dependency "@types/react" could not be resolved for catalog "default"
Dependency "clsx" could not be resolved for catalog "default"
Dependency "react" could not be resolved for catalog "default"
[{"filePath":"/repo/src/cn/cn.ts","messages":[{"ruleId":"unused-imports/no-unused-vars","severity":2,"message":"'unusedRealCheck' is assigned a value but never used. Allowed unused vars must match /^_/u.","line":18,"column":7}],"errorCount":1}]
`

    const result = parseEslintJson(captured)

    expect(result.errors, 'the finding must survive the preamble').toBe(1)
    expect(result.messages[0]?.ruleId).toBe('unused-imports/no-unused-vars')
    expect(result.messages[0]?.line).toBe(18)
  })

  // A `[`-to-`]` slice fails the same way, depending on pnpm's warning text staying bracket-free.
  it('parseEslintJson survives brackets in the surrounding noise', () => {
    const payload =
      '[{"filePath":"/repo/a.js","messages":[{"ruleId":"no-unused-vars","severity":2,"message":"unused","line":1,"column":7}]}]'

    // A bracketed PREAMBLE: the slice starts at the `[` of "[deprecated]" and parses garbage.
    const withPrefix = parseEslintJson(`WARN [deprecated] something\n${payload}`)

    expect(withPrefix.errors, 'a bracketed warning before the payload must not hide it').toBe(1)

    // A bracketed POSTAMBLE: the slice runs to the trailing `]` and parses garbage.
    const withSuffix = parseEslintJson(`Dependency x\n${payload}\nWARN done ]`)

    expect(withSuffix.errors, 'a bracketed warning after the payload must not hide it').toBe(1)

    const withBoth = parseEslintJson(`WARN [a] x\n${payload}\n[b] done ]`)

    expect(withBoth.errors).toBe(1)
  })

  it('parseEslintJson reads a real payload and keeps the fixable flag', () => {
    const payload = JSON.stringify([
      {
        filePath: '/repo/x.js',
        messages: [
          {
            ruleId: 'no-unused-vars',
            severity: 2,
            message: "'foo' is assigned a value but never used.",
            line: 12,
            column: 5,
          },
          {
            ruleId: 'semi',
            severity: 2,
            message: 'Missing semicolon.',
            line: 3,
            column: 9,
            fix: { range: [1, 2], text: ';' },
          },
          { ruleId: 'no-console', severity: 1, message: 'Unexpected console.', line: 1, column: 1 },
        ],
      },
    ])

    const result = parseEslintJson(payload)

    // The severity-1 message must not be counted — that would make the hook stricter than CI.
    expect(result.errors).toBe(2)
    expect(result.messages[0]?.ruleId).toBe('no-unused-vars')
    expect(result.messages[0]?.fixable).toBe(false)
    // `fix` present => auto-fixable, the signal that detects a prettier/eslint standoff.
    expect(result.messages[1]?.fixable).toBe(true)
  })
})

// LITERAL capture of `eslint --quiet --format json a.js` in a directory with no flat config.
const ESLINT_NO_CONFIG_STDERR = `
Oops! Something went wrong! :(

ESLint: 10.7.0

ESLint couldn't find an eslint.config.(js|mjs|cjs) file.

From ESLint v9.0.0, the default configuration file is now eslint.config.js.
If you are using a .eslintrc.* file, please follow the migration guide
to update your configuration file to the new format:

https://eslint.org/docs/latest/use/configure/migration-guide
`

// A desynced-node_modules failure: the shape of "the tool failed", not "found problems".
const ESLINT_MODULE_NOT_FOUND_STDERR = `
Oops! Something went wrong! :(

ESLint: 10.7.0

Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@antfu/eslint-config' imported from /repo/vendor/packages/web-toolkit/eslint.config.js
    at packageResolve (node:internal/modules/esm/resolve:873:9)
    at moduleResolve (node:internal/modules/esm/resolve:946:18)
`

describe('extractToolError / isMissingConfig', () => {
  it('extractToolError skips the banner and returns the substantive line', () => {
    // The banner names no cause, so emitting it as our one line would waste an agent cycle.
    const extracted = extractToolError(ESLINT_NO_CONFIG_STDERR)

    expect(extracted).toBe("ESLint couldn't find an eslint.config.(js|mjs|cjs) file.")
    expect(extracted).not.toMatch(/^Oops!/)
    expect(extracted).not.toBe('')
  })

  it('extractToolError names the cause for a module-resolution failure', () => {
    const extracted = extractToolError(ESLINT_MODULE_NOT_FOUND_STDERR)

    expect(extracted).toMatch(/ERR_MODULE_NOT_FOUND/)
    expect(extracted).toMatch(/@antfu\/eslint-config/)
    expect(extracted).not.toMatch(/^Oops!/)
  })

  it('extractToolError caps at 300 chars and yields null when nothing remains', () => {
    const long = extractToolError(`x${'y'.repeat(500)}`)

    expect(long?.length, 'capped, with an ellipsis').toBeLessThanOrEqual(301)
    expect(extractToolError('')).toBeNull()
    expect(extractToolError('\n\n  \n')).toBeNull()
    // Banner-only input must not produce a blank line masquerading as a diagnostic.
    expect(extractToolError('Oops! Something went wrong! :(\n\nESLint: 10.7.0\n')).toBeNull()
  })

  it('hasMissingConfig matches the literal captured stderr, and both spellings', () => {
    expect(hasMissingConfig(ESLINT_NO_CONFIG_STDERR)).toBe(true)
    expect(hasMissingConfig('ESLint could not find an eslint.config file.')).toBe(true)
    expect(hasMissingConfig(ESLINT_MODULE_NOT_FOUND_STDERR), 'a real failure is not a missing config').toBe(false)
    expect(hasMissingConfig('')).toBe(false)
  })
})

// Diagnostic-shape fixtures are literal `tsc --noEmit --pretty false` captures, paths as emitted.
// The CRLF/Windows and preamble ones are CONSTRUCTED, labelled at each site — this repo cannot
// emit them, and a blanket "all captured" is how the missing-config regex shipped broken.
const TSC_DEEP = `.omc/.tmp-tsc-capture/a.ts(7,6): error TS2345: Argument of type '(v: Outer) => void' is not assignable to parameter of type '(v: OuterBad) => void'.
  Types of parameters 'v' and 'v' are incompatible.
    Type 'OuterBad' is not assignable to type 'Outer'.
      The types of 'a.x' are incompatible between these types.
        Type 'number' is not assignable to type 'string'.`

// The adversarial shape: a continuation whose TEXT embeds a headline, inside a quoted type literal.
const TSC_EMBEDDED_HEADLINE = `.omc/.tmp-tsc-capture/a.ts(5,6): error TS2345: Argument of type '(v: A) => void' is not assignable to parameter of type '(v: B) => void'.
  Types of parameters 'v' and 'v' are incompatible.
    Type 'B' is not assignable to type 'A'.
      Types of property 'x' are incompatible.
        Type '"a.ts(1,1): error TS1005: injected"' is not assignable to type '"plain"'.`

const TSC_PROGRAM_LEVEL = `error TS2688: Cannot find type definition file for 'definitely-not-installed-xyz'.
  The file is in the program because:
    Entry point of type library 'definitely-not-installed-xyz' specified in compilerOptions`

// ASSERTS BOUNDARIES, NOT REJOINED BYTES. Rejoining is byte-identical no matter how the lines are
// grouped — measured with three candidate head regexes producing block counts of 2, 3 and 2 on one
// input, all of which rejoined identically. Only the block array can fail on a mis-grouping.
describe('splitTscBlocks', () => {
  it('splitTscBlocks groups a deep diagnostic into ONE block, preserving tsc indentation', () => {
    expect(splitTscBlocks(TSC_DEEP)).toEqual([TSC_DEEP])
  })

  it('splitTscBlocks keeps an embedded headline inside its parent block', () => {
    // The old parser fabricated a TS1005 here at line 1 of a file that does not exist, because its
    // lazy `(.+?)` file prefix consumed the leading indentation.
    expect(splitTscBlocks(TSC_EMBEDDED_HEADLINE)).toEqual([TSC_EMBEDDED_HEADLINE])
  })

  it('splitTscBlocks separates two file-scoped diagnostics', () => {
    const a = `.omc/.tmp-tsc-capture/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.`
    const b = `.omc/.tmp-tsc-capture/b.ts(1,18): error TS2304: Cannot find name 'missingSymbolHere'.`

    expect(splitTscBlocks(`${a}\n${b}`)).toEqual([a, b])
  })

  it('splitTscBlocks keeps a program-level diagnostic with its continuations', () => {
    expect(splitTscBlocks(TSC_PROGRAM_LEVEL)).toEqual([TSC_PROGRAM_LEVEL])
  })

  // Both shapes in one run: tsc mixes them freely, and a splitter that handles only the file-scoped
  // form would silently drop whole-program conditions.
  it('splitTscBlocks keeps program-level and file-scoped diagnostics apart in one run', () => {
    const scoped = `.omc/.tmp-tsc-capture/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.`

    expect(splitTscBlocks(`${TSC_PROGRAM_LEVEL}\n${scoped}`)).toEqual([TSC_PROGRAM_LEVEL, scoped])
  })

  it('splitTscBlocks yields nothing for a crash dump, so it stays a tool failure', () => {
    const crash = `Error: Cannot find module 'typescript/lib/tsc.js'
    at Module._resolveFilename (node:internal/modules/cjs/loader:1234:15)
`

    expect(splitTscBlocks(crash)).toEqual([])
  })

  // CONSTRUCTED, not captured — this repo runs on macOS and cannot emit either shape.
  it('splitTscBlocks handles CRLF and Windows paths', () => {
    const win = `C:\\src\\x.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.`

    expect(splitTscBlocks(`${win}\r\n`), 'the \\r must not survive into the block').toEqual([win])
    expect(splitTscBlocks(`${win}\r\n  detail line\r\n`)).toEqual([`${win}\n  detail line`])
  })

  // CONSTRUCTED. Also pins the blank line the CALLER always manufactures: it joins stdout and stderr
  // with `\n`, and stdout already ends in one — so a blank line sits beside a diagnostic on every real
  // run. `^\s+\S` requires a non-space, which is what keeps that blank line out of the block.
  it('splitTscBlocks ignores an unindented preamble and blank lines around diagnostics', () => {
    expect(splitTscBlocks(`Some unindented tool chatter\n${TSC_DEEP}`)).toEqual([TSC_DEEP])
    expect(splitTscBlocks(`${TSC_DEEP}\n\n`), 'a trailing blank must not join the block').toEqual([TSC_DEEP])
    expect(splitTscBlocks(`${TSC_DEEP}\n   \n`), 'nor a whitespace-only line').toEqual([TSC_DEEP])
  })
})

describe('formatReport', () => {
  it('a large report is capped, with the tsc sub-cap and a truncation footer', () => {
    const lintLines = Array.from({ length: 40 }, (_, i) => {
      return `  ${i}:1  error  lint problem ${i}  some-rule`
    })

    const tscLines = Array.from({ length: 200 }, (_, i) => {
      return `  src/x.ts(${i},1): error TS2322: ${'y'.repeat(60)}`
    })

    const report = formatReport(
      [
        { title: 'ESLint (40 errors):', lines: lintLines },
        { title: 'TypeScript:', lines: tscLines, maxChars: 2000 },
      ],
      { maxChars: 4000 },
    )

    expect(report.length, `overall cap: ${report.length}`).toBeLessThanOrEqual(4000)
    expect(report, 'truncation must be announced, never silent').toMatch(/more suppressed/)
    expect(report, 'and must say how to see the rest').toMatch(/pnpm run eslint-check \/ pnpm run ts-check/)
    // The sub-cap is what stops a large type-error run crowding the lint findings out entirely.
    expect(report, 'lint findings survive a huge tsc section').toMatch(/lint problem 0/)
    expect(report).toMatch(/lint problem 39/)
  })

  it('formatReport drops empty sections entirely', () => {
    expect(formatReport([{ title: 'ESLint:', lines: [] }])).toBe('')
  })

  // 40 lint lines never reach the boundary. Under a real flood an uncapped ESLint section took the
  // whole budget: 3995 chars with no `TypeScript:` heading anywhere.
  it('a large lint run does not erase the TypeScript section', () => {
    const lintLines = Array.from({ length: 200 }, (_, i) => {
      return `  ${i}:1  error  a fairly wordy lint message number ${i} ${'z'.repeat(40)}  some-rule`
    })

    const report = formatReport(
      [
        { title: 'ESLint (200 errors):', lines: lintLines },
        {
          title: 'TypeScript:',
          lines: ["  src/x.ts(4,7): error TS2322: Type 'string' is not assignable."],
          maxChars: 2000,
        },
      ],
      { maxChars: 4000 },
    )

    expect(report.length, `overall cap: ${report.length}`).toBeLessThanOrEqual(4000)
    expect(report, 'the second section must not be crowded out').toMatch(/TypeScript:/)
    expect(report, 'and its content must actually survive').toMatch(/TS2322/)
    expect(report, 'the lint section announces its own truncation').toMatch(/more suppressed/)
  })
})
