import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { LAUNCHER_SOURCE } from 'src/lib/claude-hooks/__tests__/helpers/hook-harness'
import {
  canonical,
  cleanupSettingsFixtures,
  legacySettings,
  makeRepo,
  writeRole,
} from 'src/lib/claude-hooks/__tests__/helpers/settings-fixture'
import { LANE_NAMES } from 'src/lib/claude-hooks/lane-table'
import { reconcileClaudeHooks } from 'src/lib/claude-hooks/settings-registration'

import { LAUNCHD_PATH, checkClaudeHooks } from '../checks/claude-hooks'
import type { ClaudeHooksDoctorDeps, ProbeResult } from '../checks/claude-hooks'

afterAll(() => {
  cleanupSettingsFixtures()
})

interface Call {
  command: string
  args: readonly string[]
  env: NodeJS.ProcessEnv
}

/** A fake spawner: `onLaunchd` lists the binaries `command -v` finds on the launchd PATH. */
const fakeDeps = (options: { lanes?: readonly string[] | null; onLaunchd?: readonly string[] } = {}) => {
  const calls: Call[] = []
  const lanes = options.lanes === undefined ? LANE_NAMES : options.lanes
  const onLaunchd = options.onLaunchd ?? ['node', 'ik-hook']

  const deps: ClaudeHooksDoctorDeps = {
    path: '/home/me/pnpm/bin:/usr/bin',
    run: (command, args, env): ProbeResult => {
      calls.push({ command, args, env })

      if (command === 'ik-hook')
        return lanes === null ? { status: null, stdout: '' } : { status: 0, stdout: `${lanes.join('\n')}\n` }

      return { status: onLaunchd.includes(args.at(-1)!) ? 0 : 1, stdout: '' }
    },
  }

  return { deps, calls }
}

const migratedRepo = (): string => {
  const root = makeRepo('vendor-source', canonical(legacySettings()))

  reconcileClaudeHooks({ projectRoot: root, write: true, artifactDir: dirname(LAUNCHER_SOURCE) })
  writeRole(root, 'target')

  return root
}

describe('doctor: claude hooks', () => {
  it('skips outside a git repo', () => {
    expect(checkClaudeHooks(null, fakeDeps().deps).status).toBe('skip')
  })

  it('skips a legacy-only repo and spawns nothing', () => {
    const { deps, calls } = fakeDeps()
    const result = checkClaudeHooks(makeRepo('target', canonical(legacySettings())), deps)

    expect(result).toMatchObject({ name: 'claude hooks', status: 'skip' })
    expect(calls).toEqual([])
  })

  it('passes when the digest matches, ik-hook lists every lane, and both binaries resolve on the launchd PATH', () => {
    expect(checkClaudeHooks(migratedRepo(), fakeDeps().deps).status).toBe('pass')
  })

  it('probes both node and ik-hook on the login-less PATH, through `$1` rather than shell text', () => {
    const { deps, calls } = fakeDeps()

    checkClaudeHooks(migratedRepo(), deps)

    const probes = calls.filter((call) => {
      return call.command === '/bin/sh'
    })

    expect(
      probes.map((call) => {
        return [call.args, call.env]
      }),
    ).toEqual([
      [['-c', 'command -v "$1"', 'sh', 'node'], { PATH: LAUNCHD_PATH }],
      [['-c', 'command -v "$1"', 'sh', 'ik-hook'], { PATH: LAUNCHD_PATH }],
    ])
  })

  it.each([
    ['node', ['ik-hook']],
    ['ik-hook', ['node']],
    ['node and ik-hook', []],
  ])('warns when %s is missing on the launchd PATH', (missing, onLaunchd) => {
    const result = checkClaudeHooks(migratedRepo(), fakeDeps({ onLaunchd }).deps)

    expect(result.status).toBe('warn')
    expect(result.message).toContain(`${missing} not on ${LAUNCHD_PATH}`)
    expect(result.message).toContain('sessions started outside a login shell will deny all Bash')
  })

  it('fails when ik-hook --lanes lacks a closed lane the block names', () => {
    const lanes = LANE_NAMES.filter((lane) => {
      return lane !== 'bash-deploy'
    })

    const result = checkClaudeHooks(migratedRepo(), fakeDeps({ lanes }).deps)

    expect(result.status).toBe('fail')
    expect(result.message).toMatch(/closed lane\(s\) bash-deploy/)
  })

  it('warns when ik-hook --lanes lacks only an open lane', () => {
    const lanes = LANE_NAMES.filter((lane) => {
      return lane !== 'subagent-qa'
    })

    const result = checkClaudeHooks(migratedRepo(), fakeDeps({ lanes }).deps)

    expect(result.status).toBe('warn')
    expect(result.message).toMatch(/open lane\(s\) subagent-qa/)
  })

  it('fails when ik-hook does not run at all', () => {
    expect(checkClaudeHooks(migratedRepo(), fakeDeps({ lanes: null }).deps).status).toBe('fail')
  })

  it('runs ik-hook on the shell PATH it was given', () => {
    const { deps, calls } = fakeDeps()

    checkClaudeHooks(migratedRepo(), deps)

    expect(
      calls.find((call) => {
        return call.command === 'ik-hook'
      }),
    ).toMatchObject({ args: ['--lanes'], env: { PATH: '/home/me/pnpm/bin:/usr/bin' } })
  })

  it('fails a block that does not hash to the launcher header digest', () => {
    const root = migratedRepo()
    const settingsPath = join(root, '.claude/settings.json')

    writeFileSync(settingsPath, readFileSync(settingsPath, 'utf8').replace('"timeout": 90', '"timeout": 5'))

    const result = checkClaudeHooks(root, fakeDeps().deps)

    expect(result.status).toBe('fail')
    expect(result.message).toMatch(/does not hash/)
  })

  it('fails a missing launcher next to generated entries', () => {
    const root = migratedRepo()

    rmSync(join(root, '.claude/hooks/ik-hook-launcher.mjs'))

    expect(checkClaudeHooks(root, fakeDeps().deps)).toMatchObject({
      status: 'fail',
      message: expect.stringMatching(/missing/),
    })
  })
})
