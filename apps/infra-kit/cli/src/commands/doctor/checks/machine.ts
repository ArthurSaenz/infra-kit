import { assertNever } from 'src/lib/assert-never/assert-never'
import { readDaemonState, realDaemonDeps } from 'src/lib/machine'
import type { DaemonDeps, DaemonState } from 'src/lib/machine'

import type { CheckResult } from '../check-result'

const SETUP = ['infra-kit setup']

const toVerdict = (state: DaemonState, cliVersion: string): Omit<CheckResult, 'name'> => {
  switch (state.kind) {
    case 'unsupported': {
      return { status: 'skip', message: 'the machine daemon runs on macOS only' }
    }
    case 'not-global': {
      return { status: 'skip', message: 'not judged: this infra-kit is not the global install, which owns the daemon' }
    }
    case 'no-session': {
      return { status: 'skip', message: 'you are not logged in at the screen; the daemon starts when you are' }
    }
    case 'removed': {
      return { status: 'skip', message: 'removed by you. `infra-kit setup` installs it again' }
    }
    case 'not-installed': {
      return { status: 'fail', message: 'The machine daemon is not installed', run: SETUP }
    }
    case 'disabled': {
      return { status: 'fail', message: 'The machine daemon is stopped: it is switched off in launchd', run: SETUP }
    }
    case 'stopped': {
      return { status: 'fail', message: `The machine daemon is stopped: ${state.reason}`, run: SETUP }
    }
    case 'outdated': {
      const cause = state.rolledBack ? `. Version ${cliVersion} did not start here and was rolled back` : ''

      return {
        status: 'warn',
        message: `The machine daemon is outdated: it runs ${state.version}, the CLI is ${cliVersion}${cause}`,
        run: SETUP,
      }
    }
    case 'running': {
      const note = state.provisionalPath ? '. Its PATH is provisional until you run `infra-kit setup`' : ''

      return { status: 'pass', message: `running infra-kit ${state.version} (pid ${state.pid})${note}` }
    }
    default: {
      return assertNever(state)
    }
  }
}

/** Is the machine daemon running, and is it this CLI's version? Every state that is not fine names its fix. */
export const checkMachineDaemon = async (
  cliVersion: string,
  deps: DaemonDeps = realDaemonDeps(),
): Promise<CheckResult> => {
  const name = 'machine daemon'

  try {
    return { name, ...toVerdict(await readDaemonState(deps, cliVersion), cliVersion) }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)

    return { name, status: 'fail', message: `Could not read the state of the machine daemon: ${reason}`, run: SETUP }
  }
}
