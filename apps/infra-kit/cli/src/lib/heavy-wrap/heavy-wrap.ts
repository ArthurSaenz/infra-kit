/**
 * The package scripts that must run inside a machine-wide heavy slot (`bin/ik-heavy.mjs`). Turbo cannot
 * inject a wrapper, so each script carries it, and `infra-kit audit` enforces that.
 */
export const HEAVY_TASKS = ['test', 'ts-check', 'eslint-check', 'build'] as const

export type HeavyTask = (typeof HEAVY_TASKS)[number]

/** The bin form. Build-free, so it still resolves while `build` deletes `dist`. */
export const HEAVY_PREFIX = 'ik-heavy -- '

/** Hand-written main-CLI forms. Same argv, but they need a built `dist`, so the fix rewrites them to the bin. */
const CLI_PREFIXES = ['ik heavy -- ', 'infra-kit heavy -- '] as const

/** The allow-list of the plan: it closes `&&`, `||`, `;`, `|`, `&`, backticks, redirects, `$(` and newlines. */
const SAFE_WORD = /^[\w./@:=+,-]+$/u
// A single-quoted run is inert in sh (nothing expands inside it), so `echo 'skip, see docs'` stays a no-op.
// Double quotes are left out: `$(…)` and backticks still run inside them.
const NO_OP = /^(?:echo|true|exit)(?: (?:[\w ./@:=+,-]|'[^']*')*)?$/u

const SINGLE_QUOTE_ESCAPE = "'\\''"

/**
 * Whether `script` already runs through the `ik-heavy` bin.
 *
 * @example
 * isWrapped('ik-heavy -- tsc --noEmit') // => true
 * isWrapped('ik heavy -- tsc --noEmit') // => false (normalised by the fix)
 */
export const hasWrap = (script: string): boolean => {
  return script.startsWith(HEAVY_PREFIX)
}

/**
 * Whether `script` is one whole no-op command (`echo …`, `true`, `exit 0`) that takes no slot. Only the
 * allow-listed characters may follow the command word, so `echo x && tsc` is not exempt. An empty script
 * is exempt too: the `script:<name>` check already fails it, and a wrapped empty script cannot run.
 *
 * @example
 * isNoOpScript('echo skip') // => true
 * isNoOpScript("echo 'skip'") // => true
 * isNoOpScript('true; vitest run') // => false
 */
export const matchesNoOpScript = (script: string): boolean => {
  const trimmed = script.trim()

  return trimmed.length === 0 || NO_OP.test(trimmed)
}

/** Whether `script` needs the fix: neither in the bin form nor a no-op. */
export const needsHeavyWrap = (script: string): boolean => {
  return !hasWrap(script) && !matchesNoOpScript(script)
}

/** One command of plain words whose first word is no `VAR=value` assignment, so it can be exec'd as argv. */
const matchesSimpleCommand = (script: string): boolean => {
  const words = script.split(' ')

  return (
    !words[0]?.includes('=') &&
    words.every((word) => {
      return SAFE_WORD.test(word)
    })
  )
}

/**
 * The wrapped form of a decoded script. A simple command becomes `ik-heavy -- <script>`. Anything else
 * runs through `sh -c`, with `"$@"` at the end so the arguments pnpm and turbo append still reach the
 * last command, as they do in the unwrapped script. An `ik heavy -- ` prefix is rewritten to the bin
 * form; a script already in the bin form is returned unchanged.
 *
 * @example
 * wrapScript('tsc --noEmit') // => 'ik-heavy -- tsc --noEmit'
 * @example
 * wrapScript("rm -rf dist && node ./build.js") // => `ik-heavy -- sh -c 'rm -rf dist && node ./build.js "$@"' sh`
 */
export const wrapScript = (script: string): string => {
  if (hasWrap(script)) return script

  const cliPrefix = CLI_PREFIXES.find((prefix) => {
    return script.startsWith(prefix)
  })

  if (cliPrefix) return `${HEAVY_PREFIX}${script.slice(cliPrefix.length)}`

  if (matchesSimpleCommand(script)) return `${HEAVY_PREFIX}${script}`

  const inner = `${script} "$@"`.replaceAll("'", SINGLE_QUOTE_ESCAPE)

  return `${HEAVY_PREFIX}sh -c '${inner}' sh`
}

interface Member {
  key: string
  valueStart: number
  valueEnd: number
}

const skipWhitespace = (text: string, index: number): number => {
  let next = index

  while (next < text.length && /\s/u.test(text[next]!)) next += 1

  return next
}

/** Index just past the closing quote of the JSON string that opens at `start`. */
const stringEnd = (text: string, start: number): number => {
  let next = start + 1

  while (text[next] !== '"') next += text[next] === '\\' ? 2 : 1

  return next + 1
}

/** Index just past the object or array that opens at `start`, strings skipped whole. */
const containerEnd = (text: string, start: number): number => {
  let depth = 0
  let next = start

  do {
    const char = text[next]

    if (char === '"') {
      next = stringEnd(text, next)
      continue
    }

    if (char === '{' || char === '[') depth += 1
    if (char === '}' || char === ']') depth -= 1
    next += 1
  } while (depth > 0)

  return next
}

const valueEnd = (text: string, start: number): number => {
  const char = text[start]

  if (char === '"') return stringEnd(text, start)
  if (char === '{' || char === '[') return containerEnd(text, start)

  let next = start

  while (next < text.length && !/[\s,\]}]/u.test(text[next]!)) next += 1

  return next
}

/** The direct members of the object that opens at `open`. The text is valid JSON: the caller parsed it. */
const objectMembers = (text: string, open: number): Member[] => {
  const members: Member[] = []
  let next = skipWhitespace(text, open + 1)

  while (text[next] === '"') {
    const keyEnd = stringEnd(text, next)
    const valueStart = skipWhitespace(text, skipWhitespace(text, keyEnd) + 1)
    const end = valueEnd(text, valueStart)

    members.push({ key: JSON.parse(text.slice(next, keyEnd)) as string, valueStart, valueEnd: end })

    const separator = skipWhitespace(text, end)

    next = text[separator] === ',' ? skipWhitespace(text, separator + 1) : separator
  }

  return members
}

/**
 * Replace the raw JSON value of one `scripts` entry and keep every other byte of the file: the value is
 * written through `JSON.stringify`. Throws unless the key occurs exactly once in `scripts` and holds a
 * string, because with a duplicate key the span to replace is ambiguous.
 *
 * @example
 * replaceScriptValue('{"scripts": {"build":  "tsc"}}', 'build', 'ik-heavy -- tsc')
 * // => '{"scripts": {"build":  "ik-heavy -- tsc"}}'
 */
export const replaceScriptValue = (text: string, key: string, value: string): string => {
  JSON.parse(text)

  const rootStart = skipWhitespace(text, 0)
  const scripts = text[rootStart] === '{' ? objectMembers(text, rootStart) : []

  const scriptsObject = scripts.find((member) => {
    return member.key === 'scripts'
  })

  if (!scriptsObject || text[scriptsObject.valueStart] !== '{') {
    throw new Error('package.json has no "scripts" object')
  }

  const matches = objectMembers(text, scriptsObject.valueStart).filter((member) => {
    return member.key === key
  })

  if (matches.length !== 1) {
    throw new Error(`"${key}" occurs ${matches.length} times in package.json scripts, expected exactly once`)
  }

  const [match] = matches as [Member]

  if (text[match.valueStart] !== '"') throw new Error(`"${key}" in package.json scripts is not a string`)

  return `${text.slice(0, match.valueStart)}${JSON.stringify(value)}${text.slice(match.valueEnd)}`
}

/** The heavy tasks of a `scripts` map that need the fix, in {@link HEAVY_TASKS} order. */
export const unwrappedHeavyTasks = (scripts: Readonly<Record<string, unknown>>): HeavyTask[] => {
  return HEAVY_TASKS.filter((task) => {
    const script = scripts[task]

    return typeof script === 'string' && needsHeavyWrap(script)
  })
}

/**
 * Wrap every heavy task of a package.json text that needs it. Returns the new text and the tasks it
 * wrapped; with nothing to wrap the text comes back as the same string.
 *
 * @example
 * wrapHeavyScripts('{"scripts":{"test":"vitest run"}}')
 * // => { text: '{"scripts":{"test":"ik-heavy -- vitest run"}}', wrapped: ['test'] }
 */
export const wrapHeavyScripts = (text: string): { text: string; wrapped: HeavyTask[] } => {
  const manifest = JSON.parse(text) as { scripts?: Record<string, unknown> }
  const wrapped = unwrappedHeavyTasks(manifest.scripts ?? {})

  const next = wrapped.reduce((current, task) => {
    return replaceScriptValue(current, task, wrapScript(manifest.scripts![task] as string))
  }, text)

  return { text: next, wrapped }
}
