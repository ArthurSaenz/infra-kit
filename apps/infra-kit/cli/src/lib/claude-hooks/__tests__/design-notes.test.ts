// The README's `## Design notes` hold rationale that used to live beside the code. Moving it out spent
// the one property a comment has for free: being seen by whoever edits that line. This is the partial
// refund. Every note must point back at a real file and a non-blank line, so a note about deleted code
// fails the suite instead of quietly describing something that is gone.
//
// It does NOT pin that the prose is still TRUE; no test can. That is why invariants stay inline.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { CLI_ROOT } from './helpers/hook-harness'

const HOOKS_DIR = resolve(import.meta.dirname, '..')
const README = readFileSync(join(HOOKS_DIR, 'README.md'), 'utf8')

/** The `## Design notes` body: from that heading to the next `## `, or to EOF. */
const designNotesBody = (): string | null => {
  const start = README.indexOf('\n## Design notes')

  if (start === -1) return null

  const rest = README.slice(start + 1)
  const next = rest.indexOf('\n## ')

  return next === -1 ? rest : rest.slice(0, next)
}

// `path.ts:123`, relative to the CLI package root. Built per call: a shared `/g` regex carries
// `lastIndex` between calls and starts skipping matches.
const citations = (text: string): RegExpMatchArray[] => {
  return [...text.matchAll(/((?:src|resources|scripts)\/[\w./-]+\.(?:ts|mjs)):(\d+)/g)]
}

/** Every non-test `.ts` under this directory: the hook sources whose comments point into the README. */
const hookSources = (dir: string): string[] => {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)

    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : hookSources(full)

    return entry.name.endsWith('.ts') ? [full] : []
  })
}

/** A source's comment text with the `//` and ` * ` prefixes gone, so a pointer may wrap across lines. */
const commentProse = (source: string): string => {
  return source
    .split('\n')
    .map((line) => {
      return line.replace(/^\s*(\/\/|\/?\*+\/?)\s?/, '')
    })
    .join(' ')
    .replaceAll(/\s+/g, ' ')
}

describe('rEADME design notes', () => {
  it('has a Design notes section with subsections', () => {
    expect(designNotesBody(), 'expected a `## Design notes` heading').not.toBeNull()
    expect(designNotesBody()!.split(/\n### /).length).toBeGreaterThan(1)
  })

  it('cites a source line in every subsection', () => {
    const uncited = designNotesBody()!
      .split(/\n### /)
      .slice(1)
      .filter((section) => {
        return citations(section).length === 0
      })
      .map((section) => {
        return section.split('\n')[0]
      })

    expect(uncited, 'a note nobody can trace back to code is how this section rots').toEqual([])
  })

  it('cites files that exist, at a line that exists and is not blank', () => {
    const problems = citations(designNotesBody()!).flatMap(([, file, line]) => {
      const path = join(CLI_ROOT, file!)

      if (!existsSync(path)) return [`${file}:${line} — no such file`]

      const text = readFileSync(path, 'utf8').split('\n')[Number(line) - 1]

      return text === undefined || text.trim() === '' ? [`${file}:${line} — no such line, or a blank one`] : []
    })

    expect(problems).toEqual([])
  })

  // A comment that says "see README `## X`" or "README design note "X"" is a pointer no compiler
  // checks. Rename the heading and the code's only route to its explanation dangles.
  it('still has every heading a hook source points at', () => {
    const headings = README.split('\n').filter((line) => {
      return line.startsWith('#')
    })

    const dangling = hookSources(HOOKS_DIR).flatMap((file) => {
      const prose = commentProse(readFileSync(file, 'utf8'))

      const named = [
        ...[...prose.matchAll(/README\s+`(#{2,} [^`]+)`/g)].map((match) => {
          return { heading: match[1]!, prefix: true }
        }),
        ...[...prose.matchAll(/README design notes? (?:"([^"]+)"|\(`([^`]+)`\))/g)].map((match) => {
          return { heading: (match[1] ?? match[2])!, prefix: false }
        }),
      ]

      return named
        .filter(({ heading, prefix }) => {
          return !headings.some((line) => {
            return prefix ? line.startsWith(heading) : line.startsWith('### ') && line.includes(heading)
          })
        })
        .map(({ heading }) => {
          return `${file.slice(HOOKS_DIR.length + 1)} -> ${heading}`
        })
    })

    expect(dangling).toEqual([])
  })

  it('finds the pointers it checks, so the check above is not vacuous', () => {
    const pointers = hookSources(HOOKS_DIR).filter((file) => {
      return /README/.test(readFileSync(file, 'utf8'))
    })

    expect(pointers.length).toBeGreaterThanOrEqual(3)
  })
})
