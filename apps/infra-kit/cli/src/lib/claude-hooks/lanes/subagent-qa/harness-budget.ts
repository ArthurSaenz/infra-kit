import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { SUBAGENT_QA_TIMEOUT_S } from '../../lane-table'

/** Claude Code's timeout for a hook entry that names none. */
export const HARNESS_DEFAULT_TIMEOUT_S = 600

// A whole word, so the bare `ik-hook subagent-qa` and a launcher form `… ik-hook-launcher.mjs subagent-qa; …`
// both match, and a longer lane name such as `subagent-qa-x` does not.
const LANE_TOKEN = /(?<![\w-])subagent-qa(?![\w-])/

const hasRecordShape = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const asArray = (value: unknown): unknown[] => {
  return Array.isArray(value) ? value : []
}

/** Every settings file whose `SubagentStop` entries the harness runs for this project. */
const harnessSettingsFiles = (projectDir: string, home: string = homedir()): string[] => {
  return [
    join(projectDir, '.claude', 'settings.json'),
    join(projectDir, '.claude', 'settings.local.json'),
    join(home, '.claude', 'settings.json'),
  ]
}

const timeoutsIn = (settings: unknown): number[] => {
  const groups = hasRecordShape(settings) && hasRecordShape(settings.hooks) ? asArray(settings.hooks.SubagentStop) : []

  return groups.flatMap((group) => {
    return asArray(hasRecordShape(group) ? group.hooks : null).flatMap((entry) => {
      if (!hasRecordShape(entry) || typeof entry.command !== 'string' || !LANE_TOKEN.test(entry.command)) return []

      const { timeout } = entry

      return [typeof timeout === 'number' && timeout > 0 ? timeout : HARNESS_DEFAULT_TIMEOUT_S]
    })
  })
}

/**
 * The cap the harness really applies to this gate, in seconds. `ik-hook` auto-updates, but a repo's
 * settings change only through `ik audit --fix --root`, so a new gate under a 600 s entry is the normal
 * consumer state; budgeting qa past the real kill would orphan it. Each matching entry runs with its own
 * timer, so the smallest wins. A missing file holds no entry; a file that cannot be read or parsed, or no
 * entry at all, falls back to the harness default rather than to the longer table value.
 *
 * @example
 * effectiveHarnessTimeoutS('/repo') // => 600 while /repo/.claude/settings.json still says `"timeout": 600`
 */
export const effectiveHarnessTimeoutS = (projectDir: string, home: string = homedir()): number => {
  const found: number[] = []

  for (const file of harnessSettingsFiles(projectDir, home)) {
    let text: string

    try {
      text = readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue

      return HARNESS_DEFAULT_TIMEOUT_S
    }

    try {
      found.push(...timeoutsIn(JSON.parse(text)))
    } catch {
      return HARNESS_DEFAULT_TIMEOUT_S
    }
  }

  if (found.length === 0) return HARNESS_DEFAULT_TIMEOUT_S

  return Math.min(SUBAGENT_QA_TIMEOUT_S, ...found)
}
