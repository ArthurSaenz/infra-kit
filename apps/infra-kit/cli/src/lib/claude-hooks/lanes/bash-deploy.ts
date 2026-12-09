// Blocks agent-initiated deployments; reads stay allowed. A tripwire, not a wall — the real control
// is server-side. Self-contained on purpose: this chunk imports nothing but types, so no bug in a
// sibling lane can turn a deny into a pass (lane-isolation.test.ts pins it).
//
// Gaps: `bash script.sh`, `$(which gh)`, aliases, a tool named via a variable, and any prefix
// missing from PREFIX_COMMANDS — unstripped, its own name sits at argv[0].
import type { EventParse } from '../event'
import type { LaneModule, Verdict } from '../verdict'

// Any HTTP method, since `gh api` POSTs implicitly on -f/-F. The boundary class carries quotes and
// shell operators so an assembled URL still matches; the leading `/` keeps `ls dispatches/` out.
// eslint-disable-next-line regexp/prefer-character-class -- verbatim from the legacy hook: parity (plan S3) outranks the shorter spelling
export const RE_DISPATCH = /\/dispatches([/?"';&|]|\s|$)/i
export const RE_GITHUB_API = /api\.github\.com/i
// eslint-disable-next-line regexp/prefer-w, sonarjs/concise-regex, regexp/use-ignore-case -- verbatim from the legacy hook: parity (plan S3) outranks the shorter spelling
export const RE_ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

// Matched ANYWHERE in a segment: a value-taking prefix leaves its own value at argv[0].
export const SHELL_WRAPPERS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh'])

// Stripped so the real command reaches argv[0]. An omission is a bypass — `timeout` was once missing.
export const PREFIX_COMMANDS: ReadonlySet<string> = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'builtin',
  'exec',
  'eval',
  'nohup',
  'nice',
  'stdbuf',
  'time',
  'xargs',
  'timeout',
  'setsid',
  'flock',
  'script',
  'watch',
  'ik-heavy',
])

export interface PrefixSpec {
  valueOpts: readonly string[]
  values: number
}

// What each prefix eats. Bare arity is not enough — option flags leave residue (`nice -n 10`).
export const PREFIX_SPECS: Readonly<Record<string, PrefixSpec>> = {
  sudo: { valueOpts: ['-u', '--user', '-g', '--group', '-p', '--prompt'], values: 0 },
  timeout: { valueOpts: ['-k', '--kill-after', '-s', '--signal'], values: 1 },
  nice: { valueOpts: ['-n', '--adjustment'], values: 0 },
  flock: { valueOpts: ['-w', '--timeout', '-E', '--conflict-exit-code'], values: 1 },
  script: { valueOpts: ['-c', '--command'], values: 1 },
  watch: { valueOpts: ['-n', '--interval'], values: 0 },
  xargs: { valueOpts: ['-n', '-P', '-I'], values: 0 },
  stdbuf: { valueOpts: ['-i', '-o', '-e'], values: 0 },
  env: { valueOpts: ['-u', '--unset'], values: 0 },
  // `ik-heavy -- <cmd>` runs <cmd> unchanged; the `--` is eaten as an option, so <cmd> reaches argv[0].
  'ik-heavy': { valueOpts: [], values: 0 },
}

export interface RunnerSpec {
  // Empty: the runner starts the next command itself (`npx`); else the first non-option token must be one.
  subcommands: readonly string[]
  valueOpts: readonly string[]
}

// Package runners that execute a following command. They are NOT in PREFIX_COMMANDS: `pnpm run build`
// and `yarn build` run scripts, and stripping those would turn `yarn release deliver` into an unknown
// head. A runner is peeled only at its exec sub-command, and the rest is checked like any command.
// `-c` is absent from every valueOpts on purpose: its payload is then read as the command itself.
export const PACKAGE_RUNNERS: Readonly<Record<string, RunnerSpec>> = {
  pnpm: {
    subcommands: ['exec', 'dlx'],
    valueOpts: ['-C', '--dir', '-F', '--filter', '--filter-prod', '-p', '--package'],
  },
  pnpx: { subcommands: [], valueOpts: ['-p', '--package'] },
  npx: { subcommands: [], valueOpts: ['-p', '--package', '-w', '--workspace', '--registry', '--cache', '--prefix'] },
  npm: {
    subcommands: ['exec', 'x'],
    valueOpts: ['-p', '--package', '-w', '--workspace', '--registry', '--cache', '--prefix', '--userconfig'],
  },
  yarn: { subcommands: ['exec', 'dlx'], valueOpts: ['--cwd', '-p', '--package'] },
  bunx: { subcommands: [], valueOpts: ['-p', '--package', '--cwd'] },
  bun: { subcommands: ['x'], valueOpts: ['--cwd', '-p', '--package'] },
}

// Only prefixes that DO something alone. Bare `timeout`/`flock` run nothing, and the quote-blind
// splitter manufactures exactly that from `rg "fatal|timeout" x`. Bare `env` and `time` are absent on
// purpose: alone they start no other command (`env` prints the environment), and denying them cost
// every `env | grep X` — in a heredoc body as well, which the splitter also cuts on `|`.
export const BARE_PREFIX_FAILS_CLOSED: ReadonlySet<string> = new Set([
  'sudo',
  'doas',
  'command',
  'builtin',
  'exec',
  'eval',
  'nohup',
  'nice',
  'stdbuf',
  'xargs',
])

// Keyed on the TOOL, never "unrecognised head" — that would deny `git commit -m "…gh workflow run…"`.
export const GUARDED_TOOLS: ReadonlySet<string> = new Set(['gh', 'ik', 'infra-kit'])

// The dispatch heads. curl / wget need none — checkHttp runs on every command.
export const GH_HEAD = 'gh'
export const INFRA_KIT_HEADS: ReadonlySet<string> = new Set([
  'pnpm',
  'npm',
  'npx',
  'pnpx',
  'yarn',
  'node',
  'infra-kit',
  'ik',
])

// Used ONLY when a shell wrapper is present — see checkRawShell.
export const RE_RAW_WF_RUN = /\bgh\s+workflow\s+run\b/i
export const RE_RAW_RERUN = /\bgh\s+run\s+rerun\b/i
// What makes a `gh workflow run` a deploy: the name every deploy workflow carries, anywhere in its
// arguments. Substring on purpose — over-blocking `-f note=redeploy` is the fail-closed direction.
export const RE_DEPLOY_WORKFLOW = /deploy|deliver/i
// A workflow named by its numeric id cannot be told from a deploy one. Used only inside a shell
// wrapper, where argv positions mean nothing; the boundary keeps `retries=3` and `v1.2.3` out.
export const RE_RAW_WORKFLOW_ID = /(?<![\w.=/:-])\d+(?![\w.=/:-])/
// MUST be ANDed with RE_DISPATCH — `gh api` alone is a read.
export const RE_RAW_GH_API = /\bgh\s+api\b/i

// Self-identifying, so it may match after a `/`. The lookbehind omits `/` on purpose: with it,
// `bash -c "/usr/bin/dx-release-deliver"` matched nothing, since inside a wrapper this is the only
// check. Cost is over-blocking a path ending in the name — the fail-closed direction.
export const RE_RAW_DELIVER_PREFIXED = /(?<![\w-])(dx-|release-)(release-)?deliver(?![\w/-])/i

// KEEPS its `/`: `deliver` is ordinary vocabulary here, so matching `src/deliver/` would deny
// `pnpm exec rg x src/deliver/`. A bare one therefore needs an infra-kit tool beside it.
export const RE_BARE_DELIVER = /(?<![\w/-])deliver(?![\w/-])/i
export const RE_INFRA_TOOL = /\b(ik|infra-kit|pnpm|npm|npx|pnpx|yarn|node)\b/i

// Self-identifying names only. One of checkInfraKit's two routes — never the only one.
export const RE_DELIVER_HEAD = /^(dx-|release-)(release-)?deliver$/i

// The switch: flip a line to open a rule. Delivery is deliberately absent, so no line opens prod.
// How this layer relates to settings.json's `permissions.deny` — see README `## Deploy rules`.
export const BLOCK = {
  ghWorkflowRun: false,
  ghWorkflowRunDeploy: true,
  ghRunRerun: true,
  ghApiDispatch: true,
  httpDispatch: true,
} as const

/** `reason` is surfaced to the model; the launcher turns it into the PreToolUse deny JSON. */
const denyVerdict = (reason: string): Verdict => {
  return { kind: 'deny', reason }
}

const failClosed = (reason: string): Verdict => {
  return denyVerdict(`block-deploy: ${reason} — failing closed.`)
}

const policyDeny = (reason: string): Verdict => {
  return denyVerdict(
    [
      `BLOCKED by deploy guard: ${reason}`,
      '',
      'No `/infra-kit:*` skills in this session? In a terminal: `infra-kit setup` (updates the plugin) or',
      '`claude plugin update infra-kit@infra-kit --scope project`, then restart Claude Code at the repo root.',
      '',
      'Deploying to a non-prod environment IS allowed — but it goes through infra-kit,',
      'which enforces the deploy rules:',
      '    ik release deploy-all --json --agent          # dev / stage / personal envs',
      '    ik release deploy-selected --json --agent     # a subset of services',
      'Both preview the plan and exit; re-run the same argv with --yes to execute.',
      '',
      "prod is DELIVERED, never deployed ad-hoc — and delivery is a human's call:",
      '    ik release deliver                            # run by a human, in their terminal',
      '',
      'Reading workflow state is allowed: gh run list / view / watch, gh workflow view.',
    ].join('\n'),
  )
}

/** A rule check: the deny reason it fires with, or `null` to pass to the next check. */
type RuleReason = string | null

// Two-char operators before their single-char prefixes.
export const splitIntoSegments = (text: string): string[] => {
  return text
    .replaceAll('&&', '\n')
    .replaceAll('||', '\n')
    .replaceAll(';', '\n')
    .replaceAll('|', '\n')
    .replaceAll('&', '\n')
    .split('\n')
}

// Dependency-free. Quotes go first, so `bash"` and `bash` reach the same verdict.
export const basename = (token: string): string => {
  // eslint-disable-next-line sonarjs/super-linear-regex -- verbatim from the legacy guard (parity, plan S3); a token holds no whitespace, so the run is short
  const unquoted = token.replace(/^["']+|["']+$/g, '')

  return unquoted.slice(unquoted.lastIndexOf('/') + 1).toLowerCase()
}

export interface Tokens {
  argv: string[]
  consumedValues: boolean
  lastPrefix: string | null
}

/** The index after a prefix's options and positional values. Only a DETACHED value is skipped; `-I{}` carries its own. */
const skipPrefixArguments = (raw: readonly string[], start: number, spec: PrefixSpec): number => {
  let index = start

  while (index < raw.length && raw[index]!.startsWith('-')) {
    const takesValue = spec.valueOpts.includes(raw[index]!)

    index += 1
    if (takesValue && index < raw.length) index += 1
  }

  return Math.min(index + spec.values, raw.length)
}

// Without this, argv[0] is "GH_TOKEN=x" or "env" and every check misses. `lastPrefix` names the
// prefix that was stripped, so an all-prefix segment can fail closed on it. Assignments do not set
// it — `FOO=bar && pnpm test` is benign.
export const tokenise = (segment: string): Tokens => {
  const raw = segment.trim().split(/\s+/).filter(Boolean)
  let index = 0
  let consumedValues = false
  let lastPrefix: string | null = null

  while (index < raw.length) {
    const token = raw[index]!

    if (RE_ENV_ASSIGN.test(token)) {
      index += 1
      continue
    }

    const name = basename(token)

    if (!PREFIX_COMMANDS.has(name)) break

    lastPrefix = name
    index += 1

    const spec = PREFIX_SPECS[name]

    if (!spec) continue

    const next = skipPrefixArguments(raw, index, spec)

    // ACTUAL consumption, not just "has a spec": bare `env` must still fail closed.
    if (next > index) consumedValues = true
    index = next
  }

  // Spec mis-modelled the prefix, so re-anchor on a guarded tool in the ORIGINAL tokens — a
  // mis-parse can eat the tool itself (`flock -c "gh …"` consumes `"gh`).
  if (consumedValues) {
    const at = raw.findIndex((token, position) => {
      return position > 0 && GUARDED_TOOLS.has(basename(token))
    })

    if (at !== -1) return { argv: raw.slice(at), consumedValues, lastPrefix }
  }

  return { argv: raw.slice(index), consumedValues, lastPrefix }
}

const REASON_DEPLOY_WORKFLOW =
  '`gh workflow run` names a deploy workflow, or one by numeric id — a raw dispatch skips the deploy rules infra-kit enforces (prod included).'

/** Whether the arguments of `gh workflow run` name a deploy workflow, or one by an id nobody can read. */
const targetsDeployWorkflow = (args: readonly string[]): boolean => {
  return args.some((token) => {
    return RE_DEPLOY_WORKFLOW.test(token) || /^\d+$/.test(basename(token))
  })
}

// Positional, never substring: `gh run rerun` re-runs a deploy, `gh run list` reads.
const checkGh = (argv: readonly string[], segment: string): RuleReason => {
  // basename(), as argv[0] already does — a raw read lets `gh "workflow" run x` walk past.
  const verb = basename(argv[1] ?? '')
  const object = basename(argv[2] ?? '')

  if (BLOCK.ghWorkflowRun && verb === 'workflow' && object === 'run') {
    return '`gh workflow run` bypasses infra-kit and dispatches a workflow directly.'
  }
  if (BLOCK.ghWorkflowRunDeploy && verb === 'workflow' && object === 'run') {
    if (targetsDeployWorkflow(argv.slice(3))) return REASON_DEPLOY_WORKFLOW
  }
  if (BLOCK.ghRunRerun && verb === 'run' && object === 'rerun') {
    return '`gh run rerun` re-executes a previous run, deploy runs included.'
  }
  if (BLOCK.ghApiDispatch && verb === 'api' && RE_DISPATCH.test(segment)) {
    return '`gh api` against the workflow-dispatch endpoint (it POSTs implicitly on -f/-F).'
  }

  return null
}

// The same endpoint with no `gh` in sight.
const checkHttp = (segment: string): RuleReason => {
  if (BLOCK.httpDispatch && RE_GITHUB_API.test(segment) && RE_DISPATCH.test(segment)) {
    return 'direct HTTP call to the workflow-dispatch endpoint (bypasses every gh rule).'
  }

  return null
}

// Two routes, and BOTH are needed: the prefixed name alone fails open on `ik release deliver`, the
// positional sequence alone misses `pnpm dx-release-deliver`.
const checkInfraKit = (argv: readonly string[]): RuleReason => {
  const rest = argv.slice(1)

  const prefixed = rest.find((token) => {
    return RE_DELIVER_HEAD.test(basename(token))
  })

  if (prefixed) {
    return `\`${prefixed}\` merges the release PR into main and deploys prod — irreversible, and a human's call.`
  }

  // The SEQUENCE, not two loose tokens: `rg release src/ && rg deliver src/` must stay a search.
  const at = rest.findIndex((token) => {
    return basename(token) === 'release'
  })

  const after = at === -1 ? undefined : rest[at + 1]

  if (after !== undefined && basename(after) === 'deliver') {
    return "`release deliver` merges the release PR into main and deploys prod — irreversible, and a human's call."
  }

  return null
}

// Segment-scoped: command-wide would match `rg deliver . && pnpm build`.
const hasBareDeliverWithTool = (command: string): boolean => {
  return splitIntoSegments(command).some((segment) => {
    return RE_BARE_DELIVER.test(segment) && RE_INFRA_TOOL.test(segment)
  })
}

// argv positions are meaningless once a wrapper is present, and recursing into the `-c` payload
// fails OPEN because splitIntoSegments is quote-blind. Matching the ORIGINAL string over-blocks
// instead: a false deny announces itself, a false allow is silent.
const checkRawShell = (command: string): RuleReason => {
  if (BLOCK.ghWorkflowRun && RE_RAW_WF_RUN.test(command)) {
    return '`gh workflow run` inside a shell wrapper — dispatches a workflow directly, bypassing infra-kit.'
  }
  // Command-wide, like every check here: a deploy word or a bare number anywhere beside the dispatch.
  if (
    BLOCK.ghWorkflowRunDeploy &&
    RE_RAW_WF_RUN.test(command) &&
    (RE_DEPLOY_WORKFLOW.test(command) || RE_RAW_WORKFLOW_ID.test(command))
  ) {
    return `${REASON_DEPLOY_WORKFLOW} (inside a shell wrapper)`
  }
  if (BLOCK.ghRunRerun && RE_RAW_RERUN.test(command)) {
    return '`gh run rerun` inside a shell wrapper — re-executes a previous run, deploy runs included.'
  }
  // ANDed, else `gh api repos/o/r` would deny. Subsumed by the catch-all below; it survives only to
  // name the rule the model sees.
  if (BLOCK.ghApiDispatch && RE_RAW_GH_API.test(command) && RE_DISPATCH.test(command)) {
    return '`gh api` against the workflow-dispatch endpoint inside a shell wrapper.'
  }
  if (RE_RAW_DELIVER_PREFIXED.test(command) || hasBareDeliverWithTool(command)) {
    return "a `deliver` command inside a shell wrapper — delivery merges the release PR into main and deploys prod, a human's call."
  }
  // Catches an endpoint assembled across segments, which checkHttp never sees whole.
  if (BLOCK.httpDispatch && RE_DISPATCH.test(command)) {
    return 'the workflow-dispatch endpoint appears inside a shell wrapper — this hook is the only guard on that endpoint.'
  }

  return null
}

/** The tokens a package runner starts, or `null` when this is not an exec form (`pnpm run build`). */
const runnerCommand = (argv: readonly string[], spec: RunnerSpec): readonly string[] | null => {
  const optionSpec: PrefixSpec = { valueOpts: spec.valueOpts, values: 0 }
  let index = skipPrefixArguments(argv, 1, optionSpec)

  if (spec.subcommands.length > 0) {
    if (index >= argv.length || !spec.subcommands.includes(basename(argv[index]!))) return null

    index = skipPrefixArguments(argv, index + 1, optionSpec)
  }

  return argv.slice(index)
}

/** The heavy subcommand runs its trailing command unchanged. Any `heavy` token counts, not only argv[1]: a global option before it must not skip the rules. */
const heavyCommand = (argv: readonly string[]): readonly string[] | null => {
  const heavyAt = argv.findIndex((token, position) => {
    return position > 0 && basename(token) === 'heavy'
  })

  if (heavyAt === -1) return null

  const afterHeavy = argv.slice(heavyAt + 1)
  const separator = afterHeavy.indexOf('--')

  return separator === -1 ? afterHeavy : afterHeavy.slice(separator + 1)
}

const checkHead = (argv: readonly string[], segment: string): RuleReason => {
  const head = basename(argv[0]!)

  if (head === GH_HEAD) return checkGh(argv, segment)

  const direct = INFRA_KIT_HEADS.has(head) ? checkInfraKit(argv) : null

  if (direct !== null) return direct

  // The command behind a runner or the heavy wrapper needs its own head check, prefix chain included.
  const runner = Object.hasOwn(PACKAGE_RUNNERS, head) ? PACKAGE_RUNNERS[head]! : null
  let inner: readonly string[] | null = null

  if (runner !== null) inner = runnerCommand(argv, runner)
  else if (INFRA_KIT_HEADS.has(head)) inner = heavyCommand(argv)

  if (inner === null) return null

  const innerArgv = tokenise(inner.join(' ')).argv

  return innerArgv.length === 0 ? null : checkHead(innerArgv, inner.join(' '))
}

/** One segment's verdict, or `null` to go on to the next segment. */
const checkSegment = (segment: string, command: string): Verdict | null => {
  const { argv, consumedValues, lastPrefix } = tokenise(segment)

  // Bare prefixes all the way down (`env`, `time`): we cannot say what would have run. Not when
  // values were consumed first — then nothing would have run, which is the shape the quote-blind
  // splitter makes from `rg -n "fatal|timeout" x`.
  if (argv.length === 0) {
    const failsClosed = !consumedValues && lastPrefix !== null && BARE_PREFIX_FAILS_CLOSED.has(lastPrefix)

    return failsClosed ? failClosed('command consumed entirely by prefix stripping') : null
  }

  if (RE_DELIVER_HEAD.test(basename(argv[0]!))) {
    return policyDeny(
      `\`${argv[0]}\` is infra-kit's delivery entrypoint — it merges the release PR into main and deploys prod. Irreversible, and a human's call.`,
    )
  }

  // A wrapper skips the positional gh checks — the quoted-argv[0] gap listed at the top.
  const wrapped = argv.some((token) => {
    return SHELL_WRAPPERS.has(basename(token))
  })

  const reason = wrapped ? checkRawShell(command) : checkHead(argv, segment)

  return reason === null ? null : policyDeny(reason)
}

export const decideCommand = (command: string): Verdict => {
  // UNCONDITIONAL: nested in checkRawShell it ran only when a wrapper happened to be present, and a
  // host assembled via a variable splits away from the path. Host AND path — a bare token would
  // block searching for it.
  const http = checkHttp(command)

  if (http !== null) return policyDeny(http)

  for (const segment of splitIntoSegments(command)) {
    if (!segment.trim()) continue

    const verdict = checkSegment(segment, command)

    if (verdict !== null) return verdict
  }

  return { kind: 'allow' }
}

const decideEvent = (input: EventParse): Verdict => {
  if (!input.ok) return failClosed('unparseable hook input')

  const { event } = input

  if (!event.toolName) return failClosed('missing tool_name')
  if (event.toolName !== 'Bash') return { kind: 'allow' }

  // The legacy guard crashed — and so denied — on a truthy non-string command; reading it as `''`
  // would turn that deny into an allow.
  const rawCommand = event.toolInput.command

  if (rawCommand && typeof rawCommand !== 'string') return failClosed('internal error: command is not a string')
  if (!event.command) return { kind: 'allow' }

  return decideCommand(event.command)
}

// A throw would surface as exit 70, which the launcher also denies — but with a generic reason. The
// catch keeps the lane's own message, as the legacy guard did.
export const run: LaneModule['run'] = (input) => {
  try {
    return decideEvent(input)
  } catch (error) {
    return failClosed(`internal error: ${(error as Error)?.message ?? String(error)}`)
  }
}
