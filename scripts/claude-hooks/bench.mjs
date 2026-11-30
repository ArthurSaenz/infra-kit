#!/usr/bin/env node
// AC3: per-call latency of the Bash and Edit/Write hooks, new and legacy, the way Claude Code runs them —
// each settings `command` string through `/bin/sh -c`, the event on stdin. The new lanes go through a
// smoke install's REAL pnpm shim, so the shim's `sh` startup is in the number.
//
//   apps/infra-kit/cli/scripts/smoke-global-install.sh --keep <dir>
//   node scripts/claude-hooks/bench.mjs --install <dir> [--runs 30] [--warmup 5]
//
// The legacy rows run the commands in this repo's `.claude/settings.json` against its `.claude/hooks/`,
// read-only. Every run's output is checked, so a fast failure can never pass for a fast allow.
import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { laneCommand, laneSpec } from '../../apps/infra-kit/cli/src/lib/claude-hooks/lane-table.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

const { values } = parseArgs({
  options: {
    install: { type: 'string' },
    runs: { type: 'string', default: '30' },
    warmup: { type: 'string', default: '5' },
  },
})

if (!values.install) {
  console.error('usage: bench.mjs --install <dir from smoke-global-install.sh --keep> [--runs N] [--warmup N]')
  process.exit(64)
}

const RUNS = Number(values.runs)
const WARMUP = Number(values.warmup)
const install = JSON.parse(readFileSync(join(resolve(values.install), 'smoke-install.json'), 'utf8'))
const PATH = `${install.binDir}:${dirname(process.execPath)}:/usr/bin:/bin`

// The generated guard runs `$CLAUDE_PROJECT_DIR/.claude/hooks/ik-hook-launcher.mjs`, so a scratch
// project holds the launcher the tarball ships.
const project = mkdtempSync(join(tmpdir(), 'ik-hook-bench-'))

mkdirSync(join(project, '.claude/hooks'), { recursive: true })
copyFileSync(
  join(install.packageDir, 'dist/claude-hooks/ik-hook-launcher.mjs'),
  join(project, '.claude/hooks/ik-hook-launcher.mjs'),
)

const legacyHooks = JSON.parse(readFileSync(join(REPO_ROOT, '.claude/settings.json'), 'utf8')).hooks.PreToolUse
const legacyCommand = (matcher, file) => {
  const command = legacyHooks
    .find((group) => {
      return group.matcher === matcher
    })
    ?.hooks.map((hook) => {
      return hook.command
    })
    .find((text) => {
      return text.includes(file)
    })

  if (!command) throw new Error(`.claude/settings.json has no ${matcher} hook running ${file}`)

  return command
}

const BASH_EVENT = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
const editEvent = (root) => {
  return JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(root, 'src/index.ts') } })
}

/** One hook process as the harness starts it; resolves with its wall time in ms after checking its output. */
const runHook = (command, event, projectDir) => {
  return new Promise((resolvePromise, reject) => {
    const started = process.hrtime.bigint()
    const child = spawn('/bin/sh', ['-c', command], {
      env: { PATH, HOME: project, CLAUDE_PROJECT_DIR: projectDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = ''

    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('error', reject)
    child.on('close', (status) => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6

      // `ls` and `src/index.ts` are allows: anything printed is a deny, a block or a crash.
      if (status !== 0 || output !== '') reject(new Error(`${command}\nexit ${status}: ${output}`))
      else resolvePromise(ms)
    })
    child.stdin.end(event)
  })
}

/** Several hooks at once, like the two Bash entries of one matcher group; the wall time until all exit. */
const runParallel = async (commands, event, projectDir) => {
  const started = process.hrtime.bigint()

  await Promise.all(
    commands.map((command) => {
      return runHook(command, event, projectDir)
    }),
  )

  return Number(process.hrtime.bigint() - started) / 1e6
}

const percentile = (sorted, p) => {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

const measure = async (sample) => {
  for (const _ of Array.from({ length: WARMUP })) await sample()

  const times = []

  for (const _ of Array.from({ length: RUNS })) times.push(await sample())
  times.sort((left, right) => {
    return left - right
  })

  return { p50: percentile(times, 50), p95: percentile(times, 95) }
}

const NEW = {
  deploy: laneCommand(laneSpec('bash-deploy')),
  advise: laneCommand(laneSpec('bash-advise')),
  protect: laneCommand(laneSpec('edit-protect')),
}
const LEGACY = {
  deploy: legacyCommand('Bash', 'bash-launcher.mjs'),
  advise: legacyCommand('Bash', 'bash-guard.mjs'),
  protect: legacyCommand('Edit|Write', 'protect-files.mjs'),
}

const ROWS = [
  { path: '`bash-deploy` (sh guard → launcher → shim → `ik-hook`)', kind: 'deploy' },
  { path: '`bash-advise` (shim → `ik-hook`)', kind: 'advise' },
  { path: 'Bash wall time (both in parallel)', kind: 'bash' },
  { path: '`edit-protect` (sh guard → launcher → shim → `ik-hook`)', kind: 'protect' },
]

const sampler = (commands, kind, projectDir) => {
  if (kind === 'bash') {
    return () => {
      return runParallel([commands.deploy, commands.advise], BASH_EVENT, projectDir)
    }
  }

  const event = kind === 'protect' ? editEvent(projectDir) : BASH_EVENT

  return () => {
    return runHook(commands[kind], event, projectDir)
  }
}

try {
  const format = ({ p50, p95 }) => {
    return `${p50.toFixed(0)} / ${p95.toFixed(0)} ms`
  }

  console.log(`node ${process.version}, ${RUNS} warm runs after ${WARMUP} discarded, p50 / p95\n`)
  console.log('| Path | New (p50 / p95) | Legacy (p50 / p95) |')
  console.log('|---|---|---|')

  for (const row of ROWS) {
    const measured = await measure(sampler(NEW, row.kind, project))
    const legacy = await measure(sampler(LEGACY, row.kind, REPO_ROOT))

    console.log(`| ${row.path} | ${format(measured)} | ${format(legacy)} |`)
  }
} finally {
  rmSync(project, { recursive: true, force: true })
}
