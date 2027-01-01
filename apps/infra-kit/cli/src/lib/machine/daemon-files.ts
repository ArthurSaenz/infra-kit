import { join } from 'node:path'

import { USER_CONFIG_DIR_NAME } from 'src/lib/constants'

/** The launchd label of the machine daemon, and so the name of its plist. */
export const DAEMON_LABEL = 'dev.infra-kit.daemon'

/** Loopback port of the daemon. Outside the heavy-slot pool, 29100-29163 (`bin/ik-heavy.mjs`). */
export const DAEMON_PORT = 29_180

/**
 * Exit code of a daemon whose port another program holds (`EX_TEMPFAIL`): the one failure at start that says
 * nothing about the bundle.
 */
export const PORT_TAKEN_EXIT_CODE = 75

export const IDENTITY_KEY_FILE = 'identity.key'
export const IDENTITY_CERT_FILE = 'identity.crt'

export interface DaemonFiles {
  /** Mode 0700: it holds the machine's private key. */
  dir: string
  /** The program launchd runs: a copy, because an update deletes the package's `dist` under a running process. */
  bundle: string
  /** The bundle the current one replaced. */
  previousBundle: string
  /** A new bundle while its self-check runs. */
  stagedBundle: string
  /** SHA-256 of the last bundle that did not start, so unattended runs try it once. */
  failedBundle: string
  /** Exists while a run replaces the daemon; what a killed run leaves for the next one to undo. */
  pendingSwap: string
  log: string
  stderrLog: string
  /** Outside `dir`, because it has to outlive it: the user removed the daemon and wants it to stay removed. */
  removedMark: string
  /** Outside `dir` too: a removal holds it while it deletes `dir`. */
  lock: string
}

/**
 * @example
 * daemonFiles('/Users/ada').bundle // => '/Users/ada/.infra-kit/daemon/daemon.mjs'
 */
export const daemonFiles = (home: string): DaemonFiles => {
  const configDir = join(home, USER_CONFIG_DIR_NAME)
  const dir = join(configDir, 'daemon')

  return {
    dir,
    bundle: join(dir, 'daemon.mjs'),
    previousBundle: join(dir, 'daemon.prev.mjs'),
    stagedBundle: join(dir, 'daemon.next.mjs'),
    failedBundle: join(dir, 'failed-bundle'),
    pendingSwap: join(dir, 'pending-swap.json'),
    log: join(dir, 'daemon.log'),
    stderrLog: join(dir, 'daemon.stderr.log'),
    removedMark: join(configDir, 'daemon-removed'),
    lock: join(configDir, 'daemon.lock'),
  }
}
