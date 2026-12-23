import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { RunResult } from './helpers/hook-harness'
import {
  LAUNCHER_SOURCE,
  buildIkHook,
  cleanupHarness,
  copyLauncher,
  fakeBinDir,
  parseDeny,
  protocolLine,
  runLauncher,
  shimBinDir,
  tempDir,
} from './helpers/hook-harness'

const EVENT = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
const CLOSED_LANES = ['bash-deploy', 'edit-protect'] as const

type ClosedLane = (typeof CLOSED_LANES)[number]

let launcher = ''
let fastLauncher = ''
let realBinDir = ''

beforeAll(async () => {
  launcher = copyLauncher()
  fastLauncher = copyLauncher({ timeoutMs: 300 })

  const { entryPath } = await buildIkHook()

  realBinDir = shimBinDir(entryPath)
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

/** The reason a failed run reports, from the lane's own fail channel — or a failure if it allowed. */
const failureReason = (lane: ClosedLane, result: RunResult): string => {
  if (lane === 'bash-deploy') {
    const deny = parseDeny(result.stdout)

    expect(result.status, `bash-deploy must deny through JSON on exit 0; stderr: ${result.stderr}`).toBe(0)
    expect(deny, `bash-deploy printed no deny JSON: ${JSON.stringify(result.stdout)}`).not.toBeNull()

    return deny!.reason
  }

  expect(result.status, 'edit-protect must block through exit 2').toBe(2)
  expect(result.stdout, 'edit-protect blocks on stderr, never with stdout').toBe('')

  return result.stderr
}

const RETRY_RECOVERY = 'infra-kit may be updating; retry in a minute'

/** The generic deny reason, after checking the parts every failure reason must carry. */
const genericDenyReason = (lane: ClosedLane, result: RunResult, recovery = RETRY_RECOVERY): string => {
  const reason = failureReason(lane, result)

  expect(reason).toContain(lane)
  expect(reason).toContain(recovery)
  expect(reason).toContain('.claude/hooks/README.md')

  expect(reason, 'a static launcher cannot know a last-good version, so it must never name one').not.toMatch(
    /\b\d{1,4}\.\d{1,4}\.\d{1,4}\b/,
  )

  return reason
}

const BROKEN_BINS: { name: string; script: string; mode?: number; detail: RegExp; fast?: boolean }[] = [
  { name: 'exit 1', script: 'exit 1', detail: /exit 1\b/ },
  { name: 'exit 64 (unknown lane)', script: 'exit 64', detail: /exit 64/ },
  { name: 'exit 70 (internal error)', script: 'exit 70', detail: /exit 70/ },
  { name: 'exit 2 with no line (sh syntax error)', script: 'echo "syntax error" >&2; exit 2', detail: /exit 2/ },
  { name: 'exit 0 with empty stdout', script: 'exit 0', detail: /exit 0/ },
  { name: 'SIGKILL', script: 'kill -9 $$', detail: /signal SIGKILL/ },
  { name: 'not executable', script: 'exit 0', mode: 0o644, detail: /spawn EACCES/ },
  { name: 'more than the spawn timeout', script: 'exec sleep 5', detail: /timed out after 300 ms/, fast: true },
  { name: 'non-JSON line', script: "echo 'allow'", detail: /exit 0/ },
]

const BAD_LINES: { name: string; lines: (lane: ClosedLane) => string[] }[] = [
  {
    name: 'a stray line before the protocol line',
    lines: (lane) => {
      return ['warning: something', protocolLine(lane, 'allow')]
    },
  },
  {
    name: 'two protocol lines',
    lines: (lane) => {
      return [protocolLine(lane, 'allow'), protocolLine(lane, 'allow')]
    },
  },
  {
    name: 'a wrong lane',
    lines: (lane) => {
      return [protocolLine(lane === 'bash-deploy' ? 'edit-protect' : 'bash-deploy', 'allow')]
    },
  },
  {
    name: 'an unknown protocol version',
    lines: (lane) => {
      return [JSON.stringify({ ikHook: 2, lane, decision: 'allow', reason: '' })]
    },
  },
  {
    name: 'an unknown decision',
    lines: (lane) => {
      return [protocolLine(lane, 'ok')]
    },
  },
  {
    name: 'a missing reason',
    lines: (lane) => {
      return [JSON.stringify({ ikHook: 1, lane, decision: 'allow' })]
    },
  },
]

/** A `printf` script that prints exactly these lines and exits 0. */
const printLines = (lines: string[]): string => {
  return `printf '%s\\n' ${lines
    .map((line) => {
      return `'${line}'`
    })
    .join(' ')}`
}

describe.each(CLOSED_LANES)('launcher %s — every non-verdict outcome fails closed (AC2)', (lane) => {
  it('denies when ik-hook is absent from PATH (ENOENT)', () => {
    const result = runLauncher(launcher, lane, { input: EVENT, path: tempDir('empty') })

    const reason = genericDenyReason(lane, result, 'A human must run "pnpm add -g infra-kit" in a terminal')

    expect(reason).toMatch(/spawn ENOENT/)
    expect(reason, 'a retry cannot install the CLI, so the reason must not suggest one').not.toContain(RETRY_RECOVERY)
  })

  it.each(BROKEN_BINS)('denies when ik-hook: $name', ({ script, mode, detail, fast }) => {
    const result = runLauncher(fast ? fastLauncher : launcher, lane, {
      input: EVENT,
      path: `${fakeBinDir(script, { mode })}:/usr/bin:/bin`,
    })

    expect(genericDenyReason(lane, result)).toMatch(detail)
  })

  it.each(BAD_LINES)('denies on $name', ({ lines }) => {
    const result = runLauncher(launcher, lane, {
      input: EVENT,
      path: `${fakeBinDir(printLines(lines(lane)))}:/usr/bin:/bin`,
    })

    expect(genericDenyReason(lane, result)).toMatch(/exit 0/)
  })

  // The ported lanes deny a malformed event as a verdict of their own, through the lane's channel.
  it('denies a malformed event through the real ik-hook', () => {
    const result = runLauncher(launcher, lane, { input: 'not json', path: `${realBinDir}:/usr/bin:/bin` })

    expect(failureReason(lane, result)).toMatch(
      /^(block-deploy|protect-files): unparseable hook input — failing closed\./,
    )
  })
})

describe.each(CLOSED_LANES)('launcher %s — protocol translation (S-4)', (lane) => {
  const run = (line: string): RunResult => {
    return runLauncher(launcher, lane, { input: EVENT, path: `${fakeBinDir(printLines([line]))}:/usr/bin:/bin` })
  }

  it('prints nothing and exits 0 on allow', () => {
    expect(run(protocolLine(lane, 'allow'))).toMatchObject({ status: 0, stdout: '', stderr: '' })
  })

  it('prints the PreToolUse deny JSON with the lane reason and exits 0 on deny', () => {
    const result = run(protocolLine(lane, 'deny', 'no prod deploys'))

    expect(result.status).toBe(0)

    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'no prod deploys',
      },
    })
  })

  it('writes the reason to stderr and exits 2 on block', () => {
    expect(run(protocolLine(lane, 'block', 'Blocked: pnpm-lock.yaml is a protected file'))).toMatchObject({
      status: 2,
      stdout: '',
      stderr: 'Blocked: pnpm-lock.yaml is a protected file\n',
    })
  })

  it('tolerates a protocol line without a trailing newline', () => {
    const script = `printf '%s' '${protocolLine(lane, 'allow')}'`
    const result = runLauncher(launcher, lane, { input: EVENT, path: `${fakeBinDir(script)}:/usr/bin:/bin` })

    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' })
  })

  it('hands the bin the event on stdin, unchanged and non-empty', () => {
    const capture = join(tempDir('capture'), 'event.json')

    const allowLine = printLines([protocolLine(lane, 'allow')])
    const script = `cat > '${capture}'; ${allowLine}`

    const result = runLauncher(launcher, lane, {
      input: EVENT,
      path: `${fakeBinDir(script, { drainStdin: false })}:/usr/bin:/bin`,
    })

    expect(result.status).toBe(0)
    expect(readFileSync(capture, 'utf8'), 'the bin saw an empty event — fd 0 was not forwarded via `input`').toBe(EVENT)
  })
})

describe('launcher — unknown lane', () => {
  it('exits 1 so the sh guard denies in the entry’s own channel', () => {
    const result = runLauncher(launcher, 'bash-advise', {
      input: EVENT,
      path: `${fakeBinDir(printLines([protocolLine('bash-advise', 'allow')]))}:/usr/bin:/bin`,
    })

    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
  })
})

describe('launcher source', () => {
  const source = readFileSync(LAUNCHER_SOURCE, 'utf8')

  it('imports only node: builtins', () => {
    const specifiers = [...source.matchAll(/\b(?:from|import)\s*(?:\(\s*)?['"]([^'"]+)['"]/g)].map((match) => {
      return match[1]
    })

    expect(specifiers.length, 'no import found — this guard would test nothing').toBeGreaterThan(0)

    expect(
      specifiers.filter((specifier) => {
        return !specifier?.startsWith('node:')
      }),
      'a non-builtin import lets a broken sibling or package disarm the closed lanes',
    ).toEqual([])
  })

  it('does not use import.meta.main', () => {
    expect(source).not.toContain('import.meta.main')
  })

  it('reads no environment variable except through the PATH lookup of spawnSync', () => {
    expect(source, 'an env read in the launcher is a potential kill switch (R8)').not.toMatch(/process\.env/)
  })

  it('parses under node --check', () => {
    const result = spawnSync(process.execPath, ['--check', LAUNCHER_SOURCE], { encoding: 'utf8' })

    expect(result.status, result.stderr).toBe(0)
  })
})
