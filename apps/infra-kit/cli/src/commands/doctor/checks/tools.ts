import { probeOrca } from 'src/integrations/orca'
import type { ProbeDeps } from 'src/lib/dependency-probe'
import { probeAll } from 'src/lib/dependency-probe'
import type { DependencyId } from 'src/lib/dependency-registry'

import type { CheckResult, DependencyDetail } from '../check-result'

/**
 * The rows that carry a {@link DependencyDetail} — every registry id except `portless`, whose
 * exclusion is argued in `probe-argv-single-source.test.ts`. Declared here rather than derived from
 * `DEPENDENCY_IDS` minus a filter: the exclusion is a decision, and a decision should be readable.
 */
const DETAILED_IDS: readonly DependencyId[] = ['brew', 'git', 'gh', 'doppler', 'aws']

/**
 * Probe the detailed ids once, keyed by id. Runs alongside the `--version` rows rather than replacing
 * them: the rows keep their published meaning ("resolves on PATH"), and the probe answers the richer
 * question beside it.
 */
export const probeDependencyDetails = async (deps: ProbeDeps): Promise<Map<DependencyId, DependencyDetail>> => {
  const states = await probeAll(DETAILED_IDS, deps)

  return new Map(
    states.map((state): [DependencyId, DependencyDetail] => {
      return [
        state.id,
        { manager: state.manager, version: state.version, present: state.present, onPath: state.onPath },
      ]
    }),
  )
}

/**
 * Three verdicts, not a binary probe: the Orca CLI can be on PATH while the desktop app is closed, and
 * every reveal/teardown in `worktrees add|remove` degrades on exactly that state — so a green row must
 * mean "the runtime will take a `terminal create`", which only `probeOrca` can answer.
 */
export const checkOrca = async (): Promise<CheckResult> => {
  const name = 'orca installed'
  const probe = await probeOrca()

  if (probe === 'absent') {
    return {
      name,
      status: 'fail',
      message:
        'orca is not on PATH. Install with: brew install --cask stablyai/orca/orca, then register the CLI in Orca → Settings → Experimental → CLI',
    }
  }

  if (probe === 'unreachable') {
    return { name, status: 'warn', message: 'orca is installed but the app is not running', run: ['orca open'] }
  }

  return { name, status: 'pass', message: 'Installed: orca (app running, runtime reachable)' }
}
