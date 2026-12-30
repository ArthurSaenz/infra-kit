/**
 * Ends a backend's process group once the runner that spawned it is gone. The runner stops its backends on every
 * exit it controls; a SIGKILL or the OOM killer gives it no chance to, and a detached child would live on with
 * its port and its database connections.
 */
import process from 'node:process'
import { Worker } from 'node:worker_threads'

const POLL_MS = 500

/** Names this module's own `--import` argument among those of the user. */
const MARKER = 'infra-kit-parent-watch'

/** A parent that died hands its children to another process, so a changed `ppid` is the proof. */
const watchSource = (runnerPid: number): string => {
  return `setInterval(() => { if (process.ppid !== ${runnerPid}) process.kill(-process.pid, 'SIGKILL') }, ${POLL_MS})`
}

/** Watch from inside the backend's own process, which must lead its process group. */
// A worker, because a handler can block the main loop for ever and a timer there would never fire.
export const watchParent = (runnerPid: number): void => {
  if (process.ppid !== runnerPid) process.kill(-process.pid, 'SIGKILL')

  new Worker(watchSource(runnerPid), { eval: true, execArgv: [] }).unref()
}

/**
 * The same watch as node arguments, for a process whose entry is not ours.
 *
 * It removes itself from `process.execArgv`: `child_process.fork` and `cluster` copy that list, and a fork has
 * another parent, so the watch would kill it.
 */
export const parentWatchArgs = (runnerPid: number): string[] => {
  const code = `// ${MARKER}
import process from 'node:process'
import { Worker } from 'node:worker_threads'
const at = process.execArgv.findIndex((arg) => arg.startsWith('data:') && arg.includes('${MARKER}'))
if (at > 0) process.execArgv.splice(at - 1, 2)
if (process.ppid !== ${runnerPid}) process.kill(-process.pid, 'SIGKILL')
new Worker(${JSON.stringify(watchSource(runnerPid))}, { eval: true, execArgv: [] }).unref()
`

  return ['--import', `data:text/javascript,${encodeURIComponent(code)}`]
}
