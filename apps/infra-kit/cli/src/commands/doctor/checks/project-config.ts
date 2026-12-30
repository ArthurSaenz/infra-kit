import fs from 'node:fs'
import path from 'node:path'

import { describeOverrides, readOverrideSummary } from 'src/lib/config-overrides'
import { getInfraKitConfigPaths } from 'src/lib/infra-kit-config'
import { tildify } from 'src/lib/path-display'

import type { CheckResult } from '../check-result'
import type { DoctorConfig } from '../doctor-config'

export const checkInfraKitConfigValid = (read: DoctorConfig): CheckResult => {
  const name = 'infra-kit config valid'

  if (read.error) return { name, status: 'fail', message: read.error.message }

  return {
    name,
    status: 'pass',
    message: 'infra-kit.json is valid (user overrides applied if present)',
  }
}

/**
 * Surface where this developer's user-scope override file lives and what it CONTAINS. Always passes
 * (informational) inside a git repo; fails only when the config paths can't be resolved at all.
 *
 * Three-way on purpose. Every non-excluded command now seeds layer 3 in its preAction hook — and
 * `doctor` is one of them, so by the time this check runs the file should already exist. An ABSENT
 * file therefore no longer means "not yet created", it means the seed FAILED (read-only `$HOME`, a
 * sandbox, a locked-down CI image). That failure path is `logger.debug` only, so this line is the
 * ONLY place a permanently-failing seed becomes visible — it must not be confusable with a healthy
 * empty file. Content reporting is shared with `config path` via `readOverrideSummary` /
 * `describeOverrides` (one JSON-tolerance policy: raw keys, malformed degrades, never throws).
 *
 * @example
 * await checkUserOverridePath()
 * // { name: 'user override path', status: 'pass',
 * //   message: '~/.infra-kit/projects/api/infra-kit.json (2 override(s): worktrees, mcp) — project: api' }
 * // absent  -> '… (not created — seed failed?) — project: api'
 * // empty   -> '… (empty — no overrides) — project: api'
 * // corrupt -> '… (unreadable — invalid JSON) — project: api'
 */
export const checkUserOverridePath = async (): Promise<CheckResult> => {
  const name = 'user override path'

  try {
    const paths = await getInfraKitConfigPaths()
    const exists = fs.existsSync(paths.userProject)
    const summary = await readOverrideSummary(paths.userProject, exists)
    const suffix = exists ? describeOverrides(summary) : '(not created — seed failed?)'

    return {
      name,
      status: 'pass',
      message: `${tildify(paths.userProject)} ${suffix} — project: ${paths.projectName}`,
    }
  } catch (err) {
    return { name, status: 'fail', message: (err as Error).message }
  }
}

/**
 * Surface a lingering legacy `~/.infra-kit/config.json` left behind after the
 * user-global config was renamed to `infra-kit.json`. The on-`setup` auto-rename
 * is the migration path, but a user who edits the file and never re-runs `setup`
 * would silently have their overrides stop applying — this makes that visible.
 *
 * Branches on whether the canonical `infra-kit.json` already exists so the
 * message is accurate: only the "no infra-kit.json yet" case means overrides are
 * not being applied; when both exist the legacy file is merely stale.
 * A `skip` when the paths can't resolve: nothing to surface if there's no resolvable target.
 *
 * @example
 * await checkLegacyUserGlobalConfig()
 * // { name: 'legacy user-global config', status: 'fail', message: 'Legacy user-global config.json found …' }
 */
export const checkLegacyUserGlobalConfig = async (): Promise<CheckResult> => {
  const name = 'legacy user-global config'

  let paths: Awaited<ReturnType<typeof getInfraKitConfigPaths>>

  try {
    paths = await getInfraKitConfigPaths()
  } catch {
    return { name, status: 'skip', message: 'infra-kit config paths could not be resolved' }
  }

  const legacyPath = path.join(path.dirname(paths.userGlobal), 'config.json')

  if (!fs.existsSync(legacyPath)) {
    return { name, status: 'pass', message: 'No legacy user-global config.json' }
  }

  if (!fs.existsSync(paths.userGlobal)) {
    return {
      name,
      status: 'fail',
      message: `Legacy user-global config.json found at ${tildify(legacyPath)} — setup migrates it (your overrides are not being applied)`,
      run: ['infra-kit setup --skip-tools'],
    }
  }

  return {
    name,
    status: 'fail',
    message: `Stale legacy config.json found at ${tildify(legacyPath)} — ${tildify(paths.userGlobal)} is active; remove the old file.`,
  }
}
