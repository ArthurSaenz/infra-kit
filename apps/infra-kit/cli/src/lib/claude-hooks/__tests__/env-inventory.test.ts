// AC10: no env var, config key or flag can disarm a lane (plan R8). This pins the exact set of
// variables the hook code reads, so a new one — a kill switch above all — fails here first.
//
// THE RULE. A READ names a variable and lets its value steer the code: `process.env.X`,
// `env.X` / `env['X']` on an injected env, `envInt('X', …)`, `flooredSeam(env, 'X', …)`. PASSING
// THROUGH is not a read: spreading the env whole into a child (`{ ...env, … }`), or defaulting an
// injectable `env` parameter to `process.env`. The child tools read what they read; that is their
// contract, not this layer's. Writing a key into a child env (`CLAUDE_HOOK_QA_NESTED: '1'`) is not a
// read either. Every other mention of `process.env` fails the scan as unclassified.
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const CLI_ROOT = resolve(import.meta.dirname, '../../../..')
const HOOKS_DIR = resolve(CLI_ROOT, 'src/lib/claude-hooks')

const SOURCES = [
  ...(readdirSync(HOOKS_DIR, { recursive: true }) as string[])
    .filter((name) => {
      return name.endsWith('.ts') && !name.split('/').includes('__tests__')
    })
    .map((name) => {
      return join(HOOKS_DIR, name)
    }),
  resolve(CLI_ROOT, 'src/entry/ik-hook.ts'),
  resolve(CLI_ROOT, 'resources/claude-hooks/ik-hook-launcher.mjs'),
]

/**
 * `HOME` and `PATH` are allowed too, but never as explicit reads: `HOME` only through `os.homedir()`
 * in the wait log and the qa gate's settings reader, `PATH` only as the inherited env of a spawn.
 */
const EXPECTED_READS = [
  'CLAUDE_HOOK_LOCK_POLL_MS',
  'CLAUDE_HOOK_LOCK_STALE_MS',
  'CLAUDE_HOOK_LOCK_WAIT_MS',
  'CLAUDE_HOOK_LOG_DIR',
  'CLAUDE_HOOK_QA_DEADLINE_MS',
  'CLAUDE_HOOK_QA_GRACE_MS',
  'CLAUDE_HOOK_QA_NESTED',
  'CLAUDE_PROJECT_DIR',
]

// In order: `process.env.X` is consumed before the bare `env.X` pattern, which also catches
// `options.env.X`, could count it twice.
const NAMED_READS = [
  /\bprocess\.env\.([A-Z_][A-Z0-9_]*)/g,
  /\bprocess\.env\[\s*['"]([A-Z_][A-Z0-9_]*)['"]\s*\]/g,
  /\benv\.([A-Z_][A-Z0-9_]*)/g,
  /\benv\[\s*['"]([A-Z_][A-Z0-9_]*)['"]\s*\]/g,
  /\benvInt\(\s*['"]([A-Z_][A-Z0-9_]*)['"]/g,
  /\bflooredSeam\(\s*env,\s*['"]([A-Z_][A-Z0-9_]*)['"]/g,
]

const PASS_THROUGH = [/\.\.\.process\.env\b/g, /\benv(?:: Env)? = process\.env\b/g, /\?\?\s*process\.env\b/g]

// The two helpers that read a NAME their callers supply; every caller passes a literal (above).
const DYNAMIC_READ_SITES: Record<string, RegExp> = {
  'src/lib/claude-hooks/wait-log.ts': /\benv\[name\]/g,
  'src/lib/claude-hooks/lock.ts': /\benvInt\(name,/g,
}

// Comments may legitimately name a seam; only code counts.
const stripComments = (source: string): string => {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => {
      return !line.trimStart().startsWith('//')
    })
    .join('\n')
}

const readsIn = (source: string): { names: string[]; rest: string } => {
  const names: string[] = []
  let rest = source

  for (const pattern of NAMED_READS) {
    for (const match of rest.matchAll(pattern)) names.push(match[1]!)
    rest = rest.replaceAll(pattern, '<read>')
  }

  return { names, rest }
}

interface Scan {
  reads: Map<string, string[]>
  unclassified: string[]
}

const scan = (): Scan => {
  const reads = new Map<string, string[]>()
  const unclassified: string[] = []

  for (const path of SOURCES) {
    const file = relative(CLI_ROOT, path)
    const { names, rest } = readsIn(stripComments(readFileSync(path, 'utf8')))
    let code = rest

    for (const name of names) reads.set(name, [...(reads.get(name) ?? []), file])

    for (const pattern of PASS_THROUGH) code = code.replaceAll(pattern, '<pass-through>')
    const dynamic = DYNAMIC_READ_SITES[file]

    if (dynamic) code = code.replaceAll(dynamic, '<helper>')

    for (const leftover of code.matchAll(/\bprocess\.env\b.{0,40}|\benv\[[^\]]*\]|\benvInt\([^,]*,/g)) {
      unclassified.push(`${file}: ${leftover[0]}`)
    }
  }

  return { reads, unclassified }
}

describe('hook env inventory (AC10)', () => {
  it('scans the hook sources, the entry and the launcher', () => {
    expect(
      SOURCES.some((path) => {
        return path.endsWith('lanes/subagent-qa/gate.ts')
      }),
    ).toBe(true)

    expect(
      SOURCES.some((path) => {
        return path.endsWith('ik-hook-launcher.mjs')
      }),
    ).toBe(true)
  })

  it('reads exactly the allowed variables', () => {
    const { reads } = scan()

    expect([...reads.keys()].sort(), JSON.stringify(Object.fromEntries(reads), null, 2)).toEqual(EXPECTED_READS)
  })

  it('has no env access it cannot classify as a read or a pass-through', () => {
    expect(scan().unclassified).toEqual([])
  })

  it('reads HOME only through os.homedir() in the wait log and the settings reader, and PATH never explicitly', () => {
    const homedirUsers = SOURCES.filter((path) => {
      return /\bhomedir\(\)/.test(stripComments(readFileSync(path, 'utf8')))
    }).map((path) => {
      return relative(CLI_ROOT, path)
    })

    expect(homedirUsers.sort()).toEqual([
      'src/lib/claude-hooks/lanes/subagent-qa/harness-budget.ts',
      'src/lib/claude-hooks/wait-log.ts',
    ])

    const { reads } = scan()

    expect(reads.has('HOME')).toBe(false)
    expect(reads.has('PATH')).toBe(false)
  })

  // The patterns themselves: a scanner that matches nothing passes every assertion above.
  it('classifies each spelling as the rule says', () => {
    const probe = (code: string): string[] => {
      return readsIn(code).names
    }

    expect(
      probe("process.env.A_B; process.env['C']; env.D; env['E']; envInt('F', 1, env); flooredSeam(env, 'G', 1, 2)"),
    ).toEqual(['A_B', 'C', 'D', 'E', 'F', 'G'])

    expect(probe('{ ...env, CLAUDE_HOOK_QA_NESTED: "1" }; options.env; env = process.env')).toEqual([])
    expect(probe('options.env.H')).toEqual(['H'])
  })
})
