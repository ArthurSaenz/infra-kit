import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname } from 'node:path'

import { launchAgentPath, readLaunchAgentEnvironment, renderLaunchAgent } from 'src/integrations/launchd'
import { portlessNodePath } from 'src/integrations/portless'
import { atomicWriteFileSync } from 'src/lib/constants'
import { tildify } from 'src/lib/path-display'

import type { DaemonDeps } from './daemon-deps'
import { PORT_TAKEN_EXIT_CODE, daemonFiles } from './daemon-files'
import type { DaemonFiles } from './daemon-files'
import { withDaemonLock } from './daemon-lock'
import { startService, unloadService, waitForBundle } from './daemon-service'
import { ensureIdentity } from './identity'
import { servicePath, unresolvedCommands } from './service-path'

const SELF_CHECK_TIMEOUT_MS = 7_000

const ANSWER_TIMEOUT_MS = 2_000

/** Marks a PATH that came from the update worker, not from the user's own shell. Lives in the plist beside it. */
const PROVISIONAL_PATH_COMMENT = 'infra-kit: provisional PATH'

export type DaemonOutcome =
  | 'installed'
  | 'updated'
  | 'restarted'
  | 'unchanged'
  | 'skipped-platform'
  | 'skipped-local'
  /** The user ran `daemon-remove`, and only they can undo it. */
  | 'removed'
  /** Nobody is logged in at the screen, so launchd has nowhere to run the service. */
  | 'no-session'
  /** The user switched the service off in launchd. */
  | 'disabled'
  | 'path-unresolved'
  /** This bundle failed in an earlier run and was not tried again. */
  | 'held-back'
  | 'failed'

export interface DaemonResult {
  outcome: DaemonOutcome
  message: string
  /** What went wrong, under a message that stays the same on every run. */
  detail?: string
}

/** One line for the run that saw the failure and for the runs that skip the bundle, so a report folds them. */
const DID_NOT_START = 'the machine daemon of this version did not start, and background runs skip it'

/**
 * Whether `plist` holds a PATH from an unattended install.
 *
 * @example
 * hasProvisionalPath('<?xml …?><!-- infra-kit: provisional PATH -->…') // => true
 */
export const hasProvisionalPath = (plist: string): boolean => {
  return plist.includes(`<!-- ${PROVISIONAL_PATH_COMMENT} -->`)
}

const readOrNull = (file: string): string | null => {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}

const digest = (content: string): string => {
  return createHash('sha256').update(content).digest('hex')
}

interface ChosenPath {
  path: string
  provisional: boolean
}

/** An interactive run records the caller's PATH. An unattended one only fills a gap, and never replaces a PATH. */
const choosePath = (deps: DaemonDeps, plist: string | null, unattended: boolean): ChosenPath => {
  const recorded = plist === null ? undefined : readLaunchAgentEnvironment(plist).PATH

  if (unattended && plist !== null && recorded !== undefined) {
    return { path: recorded, provisional: hasProvisionalPath(plist) }
  }

  return { path: servicePath(deps.callerPath), provisional: unattended }
}

/** One locked run. */
interface Run {
  files: DaemonFiles
  unattended: boolean
  assertHeld: () => void
}

interface Installation {
  files: DaemonFiles
  plistPath: string
  /** Throws when this run no longer holds the daemon lock (`withDaemonLock`). */
  assertHeld: () => void
  /** What is on disk before this run. */
  current: { bundle: string | null; plist: string | null }
  next: { bundle: string; plist: string; hash: string }
}

const planInstallation = (deps: DaemonDeps, run: Run, plist: string | null, chosen: ChosenPath): Installation => {
  const { files, assertHeld } = run
  const bundle = fs.readFileSync(deps.bundlePath, 'utf8')

  return {
    files,
    plistPath: launchAgentPath(deps.home, deps.label),
    assertHeld,
    current: { bundle: readOrNull(files.bundle), plist },
    next: {
      bundle,
      hash: digest(bundle),
      plist: renderLaunchAgent({
        label: deps.label,
        programArguments: [portlessNodePath(deps.home), files.bundle, `--port=${deps.port}`],
        // Only PATH: an environment loaded in the shell that runs setup must never reach the daemon.
        environment: { PATH: chosen.path },
        stderrPath: files.stderrLog,
        ...(chosen.provisional ? { comment: PROVISIONAL_PATH_COMMENT } : {}),
      }),
    },
  }
}

interface Failure {
  reason: string
  /** Only then is the bundle recorded as failed; any other failure is worth another try. */
  bundleAtFault: boolean
}

const markFailed = ({ files, next }: Installation): void => {
  atomicWriteFileSync(files.failedBundle, `${next.hash}\n`, 0o600)
}

/** The line of a Node stack that names the error; a program that printed one line of its own has only that. */
const errorLine = (stderr: string): string => {
  const lines = stderr.trim().split('\n')

  const named = lines.find((line) => {
    return /^\w*Error\b/.test(line)
  })

  return named ?? lines.at(-1) ?? ''
}

/** `exited`: the bundle itself gave up. Otherwise the time ran out, which a slow or sleeping machine causes too. */
type SelfCheck = { passed: true } | { passed: false; exited: boolean; reason: string }

const runSelfCheck = async (deps: DaemonDeps, bundle: string, path: string): Promise<SelfCheck> => {
  const { status, stderr } = await deps.run(portlessNodePath(deps.home), [bundle, '--self-check'], {
    timeoutMs: SELF_CHECK_TIMEOUT_MS,
    env: { PATH: path },
  })

  if (status === 0) return { passed: true }

  return { passed: false, exited: status !== null, reason: errorLine(stderr) || `exit ${String(status)}` }
}

/**
 * Run the new bundle beside the live one before it replaces anything. Null when it passed.
 *
 * A timeout alone does not blame the bundle. The installed bundle then runs the same check as a control: if it
 * fails too, the machine is at fault; if it passes, the new one gets a second try and a second timeout is a hang.
 */
const selfCheck = async (
  deps: DaemonDeps,
  { files, current, next }: Installation,
  path: string,
): Promise<Failure | null> => {
  atomicWriteFileSync(files.stagedBundle, next.bundle, 0o600)

  let check = await runSelfCheck(deps, files.stagedBundle, path)
  let controlPassed = false

  if (!check.passed && !check.exited && current.bundle !== null) {
    controlPassed = (await runSelfCheck(deps, files.bundle, path)).passed
    if (controlPassed) check = await runSelfCheck(deps, files.stagedBundle, path)
  }

  if (check.passed) return null

  fs.rmSync(files.stagedBundle, { force: true })

  return { reason: `self-check failed: ${check.reason}`, bundleAtFault: check.exited || controlPassed }
}

/** Stop the service and delete what would start it again. */
const uninstall = async (deps: DaemonDeps, files: DaemonFiles, plistPath: string): Promise<void> => {
  await unloadService(deps)
  for (const file of [plistPath, files.bundle, files.previousBundle]) fs.rmSync(file, { force: true })
}

interface Recovery {
  text: string
  /** The bundle from before this run answers on this machine, at this moment. */
  previousAnswers: boolean
}

/** Put back what ran before, or, on a first install, leave nothing behind that launchd would restart forever. */
const rollBack = async (deps: DaemonDeps, { files, plistPath, current }: Installation): Promise<Recovery> => {
  if (current.bundle === null || current.plist === null) {
    await uninstall(deps, files, plistPath)

    return { text: 'it was uninstalled', previousAnswers: false }
  }

  // From memory, not from `previousBundle`: when writing that copy is what failed, it holds an older version.
  atomicWriteFileSync(files.bundle, current.bundle, 0o600)
  atomicWriteFileSync(plistPath, current.plist)

  // Always a reload: launchd delays a `kickstart` by up to 10 s after a process that lived shorter than that,
  // which is what a bad bundle leaves behind. A freshly loaded service starts at once.
  await startService(deps, { reload: true })

  const reason = await waitForBundle(deps, digest(current.bundle))

  return reason === null
    ? { text: 'the previous one runs again', previousAnswers: true }
    : { text: `the previous one does not answer either: ${reason}`, previousAnswers: false }
}

interface PendingSwap {
  /** Digest of the bundle that is moving in. */
  next: string
  /** Digest of `previousBundle`, or null when there is nothing to go back to. */
  previous: string | null
}

const readPendingSwap = (files: DaemonFiles): PendingSwap | null => {
  const text = readOrNull(files.pendingSwap)

  if (text === null) return null

  try {
    return JSON.parse(text) as PendingSwap
  } catch {
    // A power loss can empty the file. The bundles on disk then say what the record said: the swap wrote both.
    const [bundle, previous] = [files.bundle, files.previousBundle].map(readOrNull)

    return { next: digest(bundle ?? ''), previous: previous == null ? null : digest(previous) }
  }
}

/** Replace the files and restart. Null when the new daemon answers; a throw is launchd's or the disk's. */
const replace = async (
  deps: DaemonDeps,
  { files, plistPath, current, next }: Installation,
  { reload }: { reload: boolean },
): Promise<string | null> => {
  const bundleChanged = current.bundle !== next.bundle
  const plistChanged = current.plist !== next.plist

  if (current.bundle !== null && bundleChanged) atomicWriteFileSync(files.previousBundle, current.bundle, 0o600)

  if (bundleChanged || plistChanged) {
    const previous = current.bundle === null || current.plist === null ? null : digest(current.bundle)

    atomicWriteFileSync(files.pendingSwap, JSON.stringify({ next: next.hash, previous } satisfies PendingSwap), 0o600)
  }

  if (bundleChanged) fs.renameSync(files.stagedBundle, files.bundle)

  if (plistChanged) {
    fs.mkdirSync(dirname(plistPath), { recursive: true })
    atomicWriteFileSync(plistPath, next.plist)
  }

  // launchd would create it readable for everyone.
  fs.appendFileSync(files.stderrLog, '', { mode: 0o600 })

  await startService(deps, { reload: reload || plistChanged })

  return waitForBundle(deps, next.hash)
}

/**
 * Undo what a killed run left: bring back the bundle it was replacing, unless the new one made it, and load the
 * service again, because launchd may not have read the plist on disk. The normal run then starts from a daemon
 * that works and judges the new bundle itself.
 */
const recoverKilledRun = async (deps: DaemonDeps, { files, assertHeld }: Run): Promise<void> => {
  const pending = readPendingSwap(files)

  if (pending === null) return

  const plistPath = launchAgentPath(deps.home, deps.label)
  const bundle = readOrNull(files.bundle)

  const answer = await deps.readHealth(ANSWER_TIMEOUT_MS).catch(() => {
    return null
  })

  let wanted = bundle === null ? null : digest(bundle)

  assertHeld()

  if (wanted === pending.next && answer?.bundle !== pending.next && pending.previous !== pending.next) {
    const previous = readOrNull(files.previousBundle)
    const hasPrevious = previous !== null && digest(previous) === pending.previous

    if (hasPrevious) atomicWriteFileSync(files.bundle, previous, 0o600)
    wanted = hasPrevious ? pending.previous : null
  }

  if (wanted === null || !fs.existsSync(plistPath)) {
    await uninstall(deps, files, plistPath)
  } else {
    await startService(deps, { reload: true })
    await waitForBundle(deps, wanted)
  }

  fs.rmSync(files.pendingSwap, { force: true })
}

const describeError = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error)
}

/**
 * How the bundle's own process ended; null while one runs or when it ended cleanly. launchd keeps the last exit code
 * beside a running process, where it tells of an earlier one.
 */
const readExitCode = async ({ launchctl, label }: DaemonDeps): Promise<number | null> => {
  const { pid, lastExit } = await launchctl.print(label)
  const code = Number.parseInt(lastExit ?? '', 10)

  return pid !== null || Number.isNaN(code) || code === 0 ? null : code
}

interface StartFailure {
  reason: string
  /** `unclear`: the daemon stayed silent, which a bundle that hangs and a slow machine have in common. */
  blame: 'bundle' | 'machine' | 'unclear'
}

/** Null when the new daemon came up. */
const attempt = async (
  deps: DaemonDeps,
  installation: Installation,
  options: { reload: boolean },
): Promise<StartFailure | null> => {
  try {
    const reason = await replace(deps, installation, options)

    if (reason === null) return null

    const exitCode = await readExitCode(deps)

    if (exitCode === null) return { reason, blame: 'unclear' }
    if (exitCode === PORT_TAKEN_EXIT_CODE) return { reason: `port ${deps.port} is taken`, blame: 'machine' }

    return { reason: `it exits at start with code ${exitCode}`, blame: 'bundle' }
  } catch (error) {
    return { reason: describeError(error), blame: 'machine' }
  }
}

const didNotStart = (files: DaemonFiles, detail: string): DaemonResult => {
  return { outcome: 'failed', message: DID_NOT_START, detail: `${detail} (see ${tildify(files.stderrLog)})` }
}

/** A rollback that fails leaves the pending swap on disk, and the next run tries the recovery again. */
const recover = async (deps: DaemonDeps, installation: Installation): Promise<Recovery> => {
  try {
    const recovery = await rollBack(deps, installation)

    fs.rmSync(installation.files.pendingSwap, { force: true })

    return recovery
  } catch (error) {
    return { text: `and the rollback failed: ${describeError(error)}`, previousAnswers: false }
  }
}

/** Swap once, and go back when it fails. Null when the new daemon answers. Changes nothing once the lock is lost. */
const swapOnce = async (
  deps: DaemonDeps,
  installation: Installation,
  options: { reload: boolean },
): Promise<(StartFailure & { recovery: Recovery }) | null> => {
  installation.assertHeld()

  const failure = await attempt(deps, installation, options)

  installation.assertHeld()

  if (failure !== null) return { ...failure, recovery: await recover(deps, installation) }

  fs.rmSync(installation.files.pendingSwap, { force: true })

  return null
}

/**
 * Silence does not blame a bundle by itself. The previous bundle is the control: if it does not answer after the
 * rollback, the machine is at fault. If it does, the machine may only have recovered meanwhile, so the new bundle
 * gets a second try, and a second silence is a hang.
 */
const swapOrRollBack = async (deps: DaemonDeps, installation: Installation): Promise<DaemonResult | null> => {
  const { files, next } = installation
  let failure = await swapOnce(deps, installation, { reload: false })

  if (failure?.blame === 'unclear' && failure.recovery.previousAnswers) {
    atomicWriteFileSync(files.stagedBundle, next.bundle, 0o600)
    // A reload for the reason `rollBack` gives: the service it just started is seconds old.
    failure = await swapOnce(deps, installation, { reload: true })
  }

  if (failure === null) return null

  const { reason, blame, recovery } = failure

  if (blame === 'bundle' || (blame === 'unclear' && recovery.previousAnswers)) {
    markFailed(installation)

    return didNotStart(files, `${reason}; ${recovery.text}`)
  }

  return { outcome: 'failed', message: `could not start the machine daemon: ${reason}; ${recovery.text}` }
}

/** Check the new bundle beside the live one, then swap. */
const update = async (deps: DaemonDeps, installation: Installation, path: string): Promise<DaemonResult | null> => {
  const failure = await selfCheck(deps, installation, path)

  if (failure === null) return swapOrRollBack(deps, installation)

  if (!failure.bundleAtFault) {
    return { outcome: 'failed', message: `could not check the new machine daemon: ${failure.reason}` }
  }

  markFailed(installation)

  return { outcome: 'failed', message: DID_NOT_START, detail: failure.reason }
}

/** The same bundle under another plist, or under the same one when the daemon was only down. */
const restart = async (deps: DaemonDeps, installation: Installation): Promise<DaemonResult | null> => {
  const { current, next } = installation

  if (current.plist !== next.plist) {
    const failure = await swapOnce(deps, installation, { reload: false })

    return failure === null
      ? null
      : {
          outcome: 'failed',
          message: `could not start the machine daemon: ${failure.reason}; ${failure.recovery.text}`,
        }
  }

  installation.assertHeld()

  // Nothing is replaced, so there is nothing to go back to.
  const failure = await attempt(deps, installation, { reload: false })

  return failure === null
    ? null
    : { outcome: 'failed', message: `the machine daemon does not answer: ${failure.reason}` }
}

/** Why an unattended run must leave the daemon as it is, or null when it may proceed. */
const unattendedHold = async (deps: DaemonDeps, files: DaemonFiles): Promise<DaemonResult | null> => {
  if (fs.existsSync(files.removedMark)) {
    return { outcome: 'removed', message: 'skipped — you removed the machine daemon' }
  }

  if (await deps.launchctl.readDisabled(deps.label)) {
    return { outcome: 'disabled', message: 'the machine daemon is switched off in launchd' }
  }

  return null
}

const describeChange = ({ current, next }: Installation): DaemonOutcome => {
  if (current.bundle === null || current.plist === null) return 'installed'

  return current.bundle === next.bundle ? 'restarted' : 'updated'
}

const install = async (deps: DaemonDeps, run: Run): Promise<DaemonResult> => {
  const { files, unattended } = run
  const plist = readOrNull(launchAgentPath(deps.home, deps.label))
  const chosen = choosePath(deps, plist, unattended)
  const missing = chosen.provisional ? unresolvedCommands(chosen.path) : []

  if (missing.length > 0) {
    return {
      outcome: 'path-unresolved',
      message: `the machine daemon needs the PATH of your shell: this background run does not find ${missing.join(', ')}`,
    }
  }

  const installation = planInstallation(deps, run, plist, chosen)
  const { current, next } = installation

  if (unattended && readOrNull(files.failedBundle)?.trim() === next.hash) {
    return { outcome: 'held-back', message: DID_NOT_START }
  }

  await ensureIdentity(files.dir, deps.run)

  const answer = await deps.readHealth(ANSWER_TIMEOUT_MS).catch(() => {
    return null
  })

  const filesCurrent = current.bundle === next.bundle && current.plist === next.plist

  if (filesCurrent && answer?.bundle === next.hash) {
    return { outcome: 'unchanged', message: `infra-kit ${answer.version} already runs on port ${deps.port}` }
  }

  const failure =
    current.bundle === next.bundle ? await restart(deps, installation) : await update(deps, installation, chosen.path)

  if (failure !== null) return failure

  fs.rmSync(files.failedBundle, { force: true })

  const note = chosen.provisional ? ' with a provisional PATH' : ''

  return { outcome: describeChange(installation), message: `runs on port ${deps.port}, started at login${note}` }
}

const converge = async (deps: DaemonDeps, run: Run): Promise<DaemonResult> => {
  const { files, unattended } = run

  // Before anything is written or cleared: launchd could not load the service, and the files would be debris.
  if (!(await deps.launchctl.print(deps.label)).session) {
    return { outcome: 'no-session', message: 'the machine daemon needs you logged in at the screen of this Mac' }
  }

  if (unattended) {
    const hold = await unattendedHold(deps, files)

    if (hold !== null) return hold
  } else {
    for (const mark of [files.removedMark, files.failedBundle]) fs.rmSync(mark, { force: true })
  }

  await recoverKilledRun(deps, run)

  return install(deps, run)
}

/**
 * Install the machine daemon, or bring the installed one to the bundle this CLI ships. Runs on every setup
 * and never throws.
 *
 * An interactive run is the user's word: it clears the removal mark and the record of a failed bundle, and
 * it records the PATH of their shell. An unattended one respects all three.
 *
 * @example
 * await convergeDaemon(realDaemonDeps(), { unattended: false }) // => { outcome: 'installed', message: '…' }
 */
export const convergeDaemon = async (
  deps: DaemonDeps,
  { unattended }: { unattended: boolean },
): Promise<DaemonResult> => {
  if (deps.platform !== 'darwin') {
    return { outcome: 'skipped-platform', message: 'skipped — the machine daemon runs on macOS only' }
  }

  if (!deps.hasGlobalBinary()) return { outcome: 'skipped-local', message: 'skipped — this install is not global' }

  try {
    return await withDaemonLock(deps, (assertHeld) => {
      return converge(deps, { files: daemonFiles(deps.home), unattended, assertHeld })
    })
  } catch (error) {
    return { outcome: 'failed', message: `could not install the machine daemon: ${describeError(error)}` }
  }
}
