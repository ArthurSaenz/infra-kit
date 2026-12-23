// Every spawned tool must die with its stage, and every qa must die with its gate. With `pnpm exec
// <tool>`, killSignal reaches only the DIRECT child, so a timeout kills pnpm while the tool keeps
// writing — invisible without a test at this level, and back the first time someone "simplifies" a
// stage. Serial (vitest.config.ts): these cases own real process groups and real timeouts.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import packageJson from '../../../../../../package.json' with { type: 'json' }
import { buildIkHook, cleanupHarness, shimBinDir } from '../../../__tests__/helpers/hook-harness'
import { renderOpen } from '../../../verdict'
import {
  freshLogDir,
  gateEnv,
  hasLiveProcess,
  killAll,
  makeHangingProject,
  readWaits,
  startGate,
  waitFor,
} from '../../subagent-qa/__tests__/helpers/qa-fixture'
import { runEditPipeline } from '../pipeline'
import { resolveBin, runStage } from '../run-stage'
import { makeEditFixture } from './helpers/edit-fixture'

let entryPath = ''

beforeAll(async () => {
  ;({ entryPath } = await buildIkHook())
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

const readPids = (pidFile: string): number[] => {
  if (!existsSync(pidFile)) return []

  return readFileSync(pidFile, 'utf8')
    .split('\n')
    .map((line) => {
      return Number(line.trim())
    })
    .filter((pid) => {
      return Number.isInteger(pid) && pid > 0
    })
}

describe('runStage', () => {
  it('reports a tool with no .bin entry as missing, without spawning', () => {
    const pkg = makeEditFixture('x\n')

    try {
      expect(resolveBin(pkg.pkgDir, 'no-such-tool-for-fixture')).toBeNull()

      expect(runStage('no-such-tool-for-fixture', [], { cwd: pkg.pkgDir, timeout: 1000 })).toMatchObject({
        missing: true,
        timedOut: false,
        status: null,
      })
    } finally {
      pkg.cleanup()
    }
  })

  // The binary exists but cannot be executed: not `missing`, and not a timeout.
  it('reports an unexecutable tool as a spawn failure', () => {
    const pkg = makeEditFixture('x\n')

    try {
      writeFileSync(join(pkg.pkgDir, 'node_modules', '.bin', 'probe'), '#!/bin/sh\n', { mode: 0o644 })

      expect(runStage('probe', [], { cwd: pkg.pkgDir, timeout: 1000 })).toMatchObject({
        missing: false,
        timedOut: false,
        spawnFailed: true,
      })
    } finally {
      pkg.cleanup()
    }
  })
})

describe('process containment', () => {
  // Plants a fake `.bin/prettier` that sleeps past the 10 s budget, so the stage has to kill it.
  it('lets no descendant survive a stage timeout', { timeout: 90_000 }, () => {
    const pkg = makeEditFixture('const x = 1\n', { fileName: 'src.js' })

    try {
      // APPENDED: prettier runs twice, and one surviving orphan is the whole defect.
      const pidFile = join(pkg.pkgDir, 'tool.pids')
      const sleeper = join(pkg.pkgDir, 'sleeper.cjs')

      writeFileSync(
        sleeper,
        `require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');\nsetTimeout(() => {}, 120000);\n`,
      )

      // A TWO-PROCESS SHIM, because real `.bin` entries are `/bin/sh` cmd-shims: a bare node fake
      // would pass whether or not the shim `exec`s, which is the mechanism under test.
      writeFileSync(
        join(pkg.pkgDir, 'node_modules', '.bin', 'prettier'),
        `#!/bin/sh\necho $$ >> ${JSON.stringify(pidFile)}\nexec "${process.execPath}" ${JSON.stringify(sleeper)} "$@"\n`,
        { mode: 0o755 },
      )

      // No configs, so only the two prettier stages run and the runtime stays at their 10 s budgets.
      const started = Date.now()
      const output = renderOpen(runEditPipeline(pkg.file, { projectDir: pkg.pkgDir }))
      const elapsed = Date.now() - started

      // The LANE returns on its own stage timeouts; relying on the harness is just a later kill.
      expect(elapsed, `must return on its own stage timeouts (took ${elapsed}ms)`).toBeLessThan(60_000)
      // AND IT MUST SAY SO: under `--log-level silent` a discarded result is a 20 s stall then exit 0.
      expect(output.exitCode, 'an expired stage must reach the agent').toBe(2)
      expect(output.stderr).toMatch(/Prettier:/)
      expect(output.stderr, 'as inconclusive, not as a finding').toMatch(/inconclusive \(timed out\)/)

      const pids = readPids(pidFile)

      expect(pids.length, 'at least one stage must have spawned the tool').toBeGreaterThanOrEqual(1)

      // SIGKILL delivery and reaping are not synchronous with the stage returning.
      const until = Date.now() + 2000

      while (pids.some(hasLiveProcess) && Date.now() < until)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
      expect(pids.filter(hasLiveProcess), 'a tool pid outlived its stage — killSignal did not reach it').toEqual([])
    } finally {
      pkg.cleanup()
    }
  })

  // The harness spawns `ik-hook subagent-qa` through the pnpm global shim, a `/bin/sh` script that
  // `exec`s node. The signal lands on that pid, so the gate's forwarding must work from there.
  it(
    'sIGTERM to a shim-started `ik-hook subagent-qa` kills qa’s group and logs "interrupted"',
    { timeout: 60_000 },
    async () => {
      const project = makeHangingProject({ withGrandchild: false })
      const logDir = freshLogDir()
      const shim = join(shimBinDir(entryPath), 'ik-hook')

      try {
        const pending = startGate(
          shim,
          ['subagent-qa'],
          gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOG_DIR: logDir, CLAUDE_HOOK_QA_GRACE_MS: '500' }),
        )

        await waitFor(() => {
          return project.pids().length > 0
        }, 10_000)

        expect(project.pids(), 'precondition: qa is running').toHaveLength(1)
        // Precondition for the shim shape: after `exec`, the pid we signal IS the node process.
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- `ps` is /bin on macOS, /usr/bin on Linux
        const command = spawnSync('ps', ['-o', 'command=', '-p', String(pending.pid)], { encoding: 'utf8' }).stdout

        expect(command).toContain(entryPath)

        pending.kill('SIGTERM')
        const res = await pending
        const [qaPid] = project.pids()

        expect(res.status).toBe(0)
        expect(hasLiveProcess(qaPid!), 'qa must not outlive the gate').toBe(false)

        // The whole group: kill(-pgid, 0) is ESRCH once no member is left.
        expect(() => {
          return process.kill(-qaPid!, 0)
        }).toThrow()

        const records = readWaits(logDir)

        expect(
          records.find(({ event }) => {
            return event === 'end'
          }),
        ).toMatchObject({ outcome: 'interrupted', impl: 'cli' })

        expect(
          records.find(({ event }) => {
            return event === 'start'
          }),
        ).toMatchObject({ cliVersion: packageJson.version })
      } finally {
        killAll(project.pids())
        rmSync(logDir, { recursive: true, force: true })
        project.cleanup()
      }
    },
  )
})
