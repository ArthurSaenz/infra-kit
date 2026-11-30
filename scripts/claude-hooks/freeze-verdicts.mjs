#!/usr/bin/env node
// Freezes what TODAY's `.claude/hooks/` decide for a corpus of Bash commands and Edit/Write paths, so the
// CLI port (docs: .omc/plans/guardrail-hooks-into-cli.md, Phase 0) can later prove identical verdicts.
// Regenerate: `node scripts/claude-hooks/freeze-verdicts.mjs`. Output is deterministic: no timestamps,
// no machine paths, sorted rows.
//
// Expanding placeholders (consumers of the fixture): replace `<project>` with the CLAUDE_PROJECT_DIR of
// the run, `<home>` with its HOME, `<other>` with a sibling directory that is NOT inside the project.
// Outputs recorded here carry the same placeholders, so a consumer re-substitutes before comparing.
//
// Node builtins only: this script must run before any workspace dependency is installed.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOOKS_DIR = join(REPO_ROOT, '.claude', 'hooks')
const TESTS_DIR = join(HOOKS_DIR, '__tests__')
const FIXTURE_PATH = join(
  REPO_ROOT,
  'apps/infra-kit/cli/src/lib/claude-hooks/__tests__/__fixtures__/verdict-corpus.json',
)

// Sentinel roots stand in for machine paths while the hooks run; they are mapped back to placeholders in
// every recorded output. They never touch the disk: the old hooks only read the strings.
const ROOTS = {
  '<project>': '/ik-freeze/project',
  '<home>': '/ik-freeze/home',
  '<other>': '/ik-freeze/other',
}

const PRINT_WIDTH = 120

const EDIT_PATHS = [
  '<project>/pnpm-lock.yaml',
  '<project>/.git/config',
  '<project>/.claude/hooks/x.mjs',
  '<home>/.claude/hooks/x.mjs',
  '<other>/.claude/hooks/x.mjs',
  '<project>/src/index.ts',
  '<project>/README.md',
]

// Today these are `allow` because protect-files.mjs matches only `pnpm-lock.yaml` and `.git/` substrings.
// The port adds an anchored `<project>/.claude/hooks/` rule, so this one path flips to `block`.
const PROTECTED_BASE_PATH = '<project>/.claude/hooks/x.mjs'

const EDIT_TOOLS = ['Edit', 'Write']

// ---------------------------------------------------------------------------------------------------
// Literal extraction. Each test file is read as TEXT and only its literals are evaluated in a vm: the
// tests are not importable (their tables are module-private and importing runs node:test).

const evalLiteral = (text, context = {}) => vm.runInNewContext(`(${text})`, { ...context })

// Top-level `const NAME = [` ... `];` tables. Both delimiters sit at column 0 in these files; a bracket
// matcher is deliberately avoided because table rows contain unbalanced quotes inside regex literals
// (e.g. /is infra-kit's delivery entrypoint/).
const TABLE_START = /^const ([A-Z][A-Z0-9_]*) = \[$/gm

const tableLiterals = (source, context) => {
  const found = []

  for (const match of source.matchAll(TABLE_START)) {
    const bodyStart = match.index + match[0].length - 1
    const end = source.indexOf('\n];', bodyStart)
    const table = evalLiteral(source.slice(bodyStart, end + 2), context)

    found.push(...table.map(commandOfRow))
  }

  return found
}

// Rows are `'cmd'`, `[label, cmd]` or `[cmd, /regex/]` (MESSAGES). A second element that is not a string
// means the first one is the command.
const commandOfRow = (row) => {
  if (typeof row === 'string') return row

  return typeof row[1] === 'string' ? row[1] : row[0]
}

// `for (const command of [ ... ]) {` inline arrays; the closing `]) {` is the first one after the opener.
const INLINE_LOOP = /\bof \[/g

const inlineLoopLiterals = (source, context) => {
  const found = []

  for (const match of source.matchAll(INLINE_LOOP)) {
    const bodyStart = match.index + match[0].length - 1
    const end = source.indexOf(']) {', bodyStart)

    found.push(...evalLiteral(source.slice(bodyStart, end + 1), context).map(commandOfRow))
  }

  return found
}

// `check('x')`, `bash('x')` and `decision('x')` with a literal argument. Template literals may use ${HOST}.
const CALL_LITERAL = /\b(?:check|bash|decision)\(('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)\s*[,)]/g

const callLiterals = (source, context) => {
  return [...source.matchAll(CALL_LITERAL)].map((match) => evalLiteral(match[1], context))
}

const readTest = (name) => readFileSync(join(TESTS_DIR, name), 'utf8')

const SHARED_CONTEXT = { HOST: 'https://api.github.com', PATH: 'repos/o/r/actions/workflows/w.yml/dispatches' }

const SOURCES = [
  {
    file: '.claude/hooks/__tests__/bash-guard-corpus.json',
    read: 'every `command` field of the JSON array',
    collect: () => JSON.parse(readTest('bash-guard-corpus.json')).map((entry) => entry.command),
  },
  {
    file: '.claude/hooks/__tests__/block-deploy.test.mjs',
    read: 'top-level `const NAME = [` tables evaluated in a vm, plus `of [` loop arrays and check/bash/decision string-literal calls',
    collect: () => {
      const source = readTest('block-deploy.test.mjs')
      return [
        ...tableLiterals(source, SHARED_CONTEXT),
        ...inlineLoopLiterals(source, SHARED_CONTEXT),
        ...callLiterals(source, SHARED_CONTEXT),
      ]
    },
  },
  {
    file: '.claude/hooks/__tests__/bash-guard.test.mjs',
    read: '`of [` loop arrays plus check/bash/decision string-literal calls (the file has no top-level tables)',
    collect: () => {
      const source = readTest('bash-guard.test.mjs')
      return [
        ...tableLiterals(source, SHARED_CONTEXT),
        ...inlineLoopLiterals(source, SHARED_CONTEXT),
        ...callLiterals(source, SHARED_CONTEXT),
      ]
    },
  },
  {
    file: '.claude/hooks/__tests__/guard-policy.test.mjs',
    read: 'same extractors; the file holds grep patterns, not commands, so it contributes no rows',
    collect: () => {
      const source = readTest('guard-policy.test.mjs')
      return [
        ...tableLiterals(source, SHARED_CONTEXT),
        ...inlineLoopLiterals(source, SHARED_CONTEXT),
        ...callLiterals(source, SHARED_CONTEXT),
      ]
    },
  },
]

// ---------------------------------------------------------------------------------------------------
// Running the real hooks.

const compareText = (a, b) => {
  if (a < b) return -1

  return a > b ? 1 : 0
}

const expand = (text) =>
  Object.entries(ROOTS).reduce((acc, [placeholder, root]) => acc.replaceAll(placeholder, root), text)

const collapse = (text) =>
  Object.entries(ROOTS).reduce((acc, [placeholder, root]) => acc.replaceAll(root, placeholder), text)

// A scrubbed env keeps the fixture independent of whatever the maintainer's shell has loaded.
const hookEnv = () => ({
  PATH: process.env.PATH,
  HOME: ROOTS['<home>'],
  CLAUDE_PROJECT_DIR: ROOTS['<project>'],
})

const parseMaybeJson = (text) => {
  if (text === '') return ''

  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const runHook = (file, event) => {
  const result = spawnSync(process.execPath, [join(HOOKS_DIR, file)], {
    input: expand(JSON.stringify(event)),
    encoding: 'utf8',
    env: hookEnv(),
  })

  // A crash or signal is not a verdict; recording it would freeze a bug as the expected answer.
  if (result.status !== 0 && result.status !== 2) {
    throw new Error(`${file} exited ${result.status} (${result.signal ?? 'no signal'}): ${result.stderr}`)
  }

  return { exit: result.status, stdout: collapse(result.stdout), stderr: collapse(result.stderr) }
}

const lane = (raw, verdict) => ({
  exit: raw.exit,
  verdict,
  stdout: parseMaybeJson(raw.stdout),
  stderr: raw.stderr,
})

const hookOutput = (stdout) => (typeof stdout === 'object' ? stdout.hookSpecificOutput : undefined)

const deployVerdict = (raw) => {
  if (raw.exit === 2) return 'block'

  return hookOutput(parseMaybeJson(raw.stdout))?.permissionDecision === 'deny' ? 'deny' : 'allow'
}

const advisoryVerdict = (raw) => {
  if (raw.exit === 2) return 'block'

  return hookOutput(parseMaybeJson(raw.stdout))?.additionalContext === undefined ? 'allow' : 'advise'
}

const protectVerdict = (raw) => (raw.exit === 2 ? 'block' : 'allow')

const bashRow = (command, sources) => {
  const event = { tool_name: 'Bash', tool_input: { command } }
  const deploy = runHook('bash-launcher.mjs', event)
  const advise = runHook('bash-guard.mjs', event)

  return {
    tool: 'Bash',
    input: { command },
    sources,
    lanes: {
      'bash-advise': lane(advise, advisoryVerdict(advise)),
      'bash-deploy': lane(deploy, deployVerdict(deploy)),
    },
  }
}

const editRow = (tool, filePath) => {
  const raw = runHook('protect-files.mjs', { tool_name: tool, tool_input: { file_path: filePath } })
  const row = {
    tool,
    input: { file_path: filePath },
    sources: ['synthetic'],
    lanes: { 'edit-protect': lane(raw, protectVerdict(raw)) },
  }

  return filePath === PROTECTED_BASE_PATH ? { ...row, expectChange: 'protected-base' } : row
}

// ---------------------------------------------------------------------------------------------------
// Fixture assembly.

const collectCommands = () => {
  const bySource = SOURCES.map((source) => ({ ...source, literals: source.collect().filter((c) => c !== '') }))
  const owners = new Map()

  for (const source of bySource) {
    for (const command of source.literals) {
      owners.set(command, [...new Set([...(owners.get(command) ?? []), source.file])])
    }
  }

  const summary = bySource.map((source) => {
    const unique = new Set(source.literals)
    const firstSeen = [...unique].filter((command) => owners.get(command)[0] === source.file)

    return {
      file: source.file,
      read: source.read,
      literals: source.literals.length,
      unique: unique.size,
      newRows: firstSeen.length,
    }
  })

  return { owners, summary }
}

const distribution = (rows) => {
  const counts = {}

  for (const row of rows) {
    for (const [laneName, result] of Object.entries(row.lanes)) {
      counts[laneName] ??= {}
      counts[laneName][result.verdict] = (counts[laneName][result.verdict] ?? 0) + 1
    }
  }

  return Object.fromEntries(
    Object.entries(counts)
      .sort(([a], [b]) => compareText(a, b))
      .map(([laneName, verdicts]) => [
        laneName,
        Object.fromEntries(Object.entries(verdicts).sort(([a], [b]) => compareText(a, b))),
      ]),
  )
}

const build = () => {
  const { owners, summary } = collectCommands()
  const bashRows = [...owners.keys()].sort(compareText).map((command) => bashRow(command, owners.get(command)))
  const editRows = EDIT_PATHS.flatMap((filePath) => EDIT_TOOLS.map((tool) => editRow(tool, filePath)))
  const rows = [...bashRows, ...editRows]

  return {
    header: {
      rowCount: rows.length,
      bashRows: bashRows.length,
      editRows: editRows.length,
      sources: [
        ...summary,
        {
          file: 'scripts/claude-hooks/freeze-verdicts.mjs',
          read: 'EDIT_PATHS x EDIT_TOOLS',
          literals: editRows.length,
          unique: editRows.length,
          newRows: editRows.length,
        },
      ],
      placeholders: Object.keys(ROOTS),
      expandPlaceholders:
        '<project> = CLAUDE_PROJECT_DIR of the run, <home> = HOME, <other> = a directory outside the project; recorded stdout and stderr use the same placeholders',
      lanes: {
        'bash-advise': 'bash-guard.mjs; verdicts allow | block | advise',
        'bash-deploy': 'bash-launcher.mjs (fronts block-deploy.mjs); verdicts allow | deny | block',
        'edit-protect': 'protect-files.mjs; verdicts allow | block',
      },
      verdictDistribution: distribution(rows),
    },
    rows,
  }
}

// ---------------------------------------------------------------------------------------------------
// Serializer. Emits the shape `prettier --check` accepts for JSON (expanded objects, arrays of scalars
// flat while they fit in PRINT_WIDTH), so the fixture needs no prettier pass and no ignore entry.

const isContainer = (value) => typeof value === 'object' && value !== null

const serialize = (value, depth, column, trailing) => {
  if (!isContainer(value)) return JSON.stringify(value)

  const pad = '  '.repeat(depth + 1)
  const close = '  '.repeat(depth)

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'

    const flat = `[${value.map((item) => JSON.stringify(item)).join(', ')}]`
    if (!value.some(isContainer) && column + flat.length + trailing <= PRINT_WIDTH) return flat

    const items = value.map((item, index) => {
      const last = index === value.length - 1
      return `${pad}${serialize(item, depth + 1, pad.length, last ? 0 : 1)}`
    })

    return `[\n${items.join(',\n')}\n${close}]`
  }

  const entries = Object.entries(value)
  if (entries.length === 0) return '{}'

  const lines = entries.map(([key, item], index) => {
    const prefix = `${pad}${JSON.stringify(key)}: `
    const last = index === entries.length - 1
    return `${prefix}${serialize(item, depth + 1, prefix.length, last ? 0 : 1)}`
  })

  return `{\n${lines.join(',\n')}\n${close}}`
}

const fixture = build()

mkdirSync(dirname(FIXTURE_PATH), { recursive: true })
writeFileSync(FIXTURE_PATH, `${serialize(fixture, 0, 0, 0)}\n`)
process.stdout.write(`verdict-corpus: ${fixture.header.rowCount} rows -> ${FIXTURE_PATH}\n`)
