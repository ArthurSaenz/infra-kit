import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterAll, describe, expect, it } from 'vitest'

import { LANE_TABLE, laneCommand } from '../lane-table'
import type { LaneSpec } from '../lane-table'
import { LAUNCHD_PATH, cleanupHarness, parseDeny, tempDir } from './helpers/hook-harness'

/**
 * The generated closed-lane `command` is what Claude Code runs through a shell. It must deny when
 * `node` is missing or not executable, or when the launcher exits outside {0, 2}, and pass the
 * launcher's own 0 and 2 through untouched. zsh is the login shell on macOS; Linux runners often lack
 * it, and `/bin/sh` is the shell the harness uses there.
 */
const SHELLS = ['/bin/sh', ...(process.platform === 'darwin' || existsSync('/bin/zsh') ? ['/bin/zsh'] : [])]

const CLOSED = LANE_TABLE.filter((spec) => {
  return spec.direction === 'closed'
})

afterAll(() => {
  cleanupHarness()
})

/** A project dir whose `.claude/hooks/ik-hook-launcher.mjs` is a stub with the given body. */
const projectWithLauncher = (body: string): string => {
  const project = tempDir('project')
  const hooks = join(project, '.claude', 'hooks')

  mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, 'ik-hook-launcher.mjs'), body)

  return project
}

const runGuard = (shell: string, spec: LaneSpec, options: { path: string; project: string }) => {
  // `env -i`: nothing from the test process leaks in, exactly like a launchd-started session.
  return spawnSync(
    '/usr/bin/env',
    ['-i', `PATH=${options.path}`, `CLAUDE_PROJECT_DIR=${options.project}`, shell, '-c', laneCommand(spec)],
    {
      input: '{}',
      encoding: 'utf8',
    },
  )
}

/** The fallback message from the lane's own channel, after checking the channel itself. */
const fallbackMessage = (spec: LaneSpec, result: ReturnType<typeof runGuard>): string => {
  if (spec.name === 'bash-deploy') {
    expect(result.status).toBe(0)

    const deny = parseDeny(result.stdout)

    expect(deny, `no deny JSON: ${JSON.stringify(result.stdout)}`).not.toBeNull()

    return deny!.reason
  }

  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')

  return result.stderr
}

const NODE_DIR = dirname(process.execPath)

describe.each(SHELLS)('closed-lane sh guard under %s', (shell) => {
  describe.each(CLOSED)('$name', (spec) => {
    it('denies with s=127 when node is not on a launchd-style PATH', () => {
      expect(
        LAUNCHD_PATH.split(':').some((dir) => {
          return existsSync(join(dir, 'node'))
        }),
        'precondition: this machine has node on the launchd PATH, so the no-node row would test nothing',
      ).toBe(false)

      expect(
        fallbackMessage(spec, runGuard(shell, spec, { path: LAUNCHD_PATH, project: projectWithLauncher('') })),
      ).toContain('launcher exit 127')
    })

    it('denies when node is present but not executable', () => {
      const dir = tempDir('noexec-node')

      writeFileSync(join(dir, 'node'), '#!/bin/sh\nexit 0\n')
      chmodSync(join(dir, 'node'), 0o644)

      const result = runGuard(shell, spec, { path: `${dir}:${LAUNCHD_PATH}`, project: projectWithLauncher('') })

      expect(fallbackMessage(spec, result)).toMatch(/launcher exit 12[67]/)
    })

    it('denies when the launcher exits 1', () => {
      const project = projectWithLauncher('process.exit(1)\n')

      const result = runGuard(shell, spec, { path: `${NODE_DIR}:${LAUNCHD_PATH}`, project })

      expect(fallbackMessage(spec, result)).toContain('launcher exit 1')
    })

    it('denies when the launcher does not parse', () => {
      const project = projectWithLauncher('import {\n')

      const result = runGuard(shell, spec, { path: `${NODE_DIR}:${LAUNCHD_PATH}`, project })

      expect(fallbackMessage(spec, result)).toContain('launcher exit 1')
    })

    it('passes the launcher’s exit 0 and its stdout through unchanged', () => {
      const project = projectWithLauncher('process.stdout.write(\'{"verdict":"from-launcher"}\')\n')
      const result = runGuard(shell, spec, { path: `${NODE_DIR}:${LAUNCHD_PATH}`, project })

      expect(result).toMatchObject({ status: 0, stdout: '{"verdict":"from-launcher"}', stderr: '' })
    })

    it('passes the launcher’s exit 2 and its stderr through unchanged', () => {
      const project = projectWithLauncher("process.stderr.write('Blocked: x\\n'); process.exitCode = 2\n")
      const result = runGuard(shell, spec, { path: `${NODE_DIR}:${LAUNCHD_PATH}`, project })

      expect(result).toMatchObject({ status: 2, stdout: '', stderr: 'Blocked: x\n' })
    })
  })
})
