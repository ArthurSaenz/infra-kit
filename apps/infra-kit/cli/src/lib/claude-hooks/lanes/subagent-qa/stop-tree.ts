import { execFileSync } from 'node:child_process'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

import { errorCode } from '../../wait-log'

export const hasLiveProcess = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch (err) {
    return errorCode(err) === 'EPERM'
  }
}

const signal = (pid: number, name: NodeJS.Signals): void => {
  try {
    process.kill(pid, name)
  } catch {
    // Already gone.
  }
}

const childrenByParent = (table: string): Map<number, number[]> => {
  const children = new Map<number, number[]>()

  for (const line of table.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)

    if (!pid || ppid === undefined) continue
    const siblings = children.get(ppid) ?? []

    siblings.push(pid)
    children.set(ppid, siblings)
  }

  return children
}

/**
 * Turbo puts each task in its own process group, so signalling qa's group never reaches them, and
 * once turbo dies they are reparented to pid 1 and unreachable by ppid. Snapshot the tree BEFORE the
 * first signal, while every task still hangs off qa.
 */
export const descendantsOf = (rootPid: number): number[] => {
  let table: string

  try {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- `ps` lives in /bin on macOS, /usr/bin on some Linux; only PATH finds both
    table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
  } catch {
    return []
  }

  const children = childrenByParent(table)
  const found: number[] = []
  const queue = [rootPid]

  while (queue.length > 0) {
    for (const child of children.get(queue.pop()!) ?? []) {
      found.push(child)
      queue.push(child)
    }
  }

  return found
}

const waitUntilDead = async (pids: number[], ms: number): Promise<void> => {
  const until = Date.now() + ms

  while (pids.some(hasLiveProcess) && Date.now() < until) await sleep(100)
}

/**
 * `firstSignal` to the group, SIGKILL after `graceMs`, then each straggler from the snapshot one by
 * one. Returns how many processes outlived the group signals and had to be reaped individually.
 *
 * @example
 * await stopTree(qa.pid, 'SIGINT', 10_000) // => 0 when the group signals reached every process
 */
export const stopTree = async (leaderPid: number, firstSignal: NodeJS.Signals, graceMs: number): Promise<number> => {
  const tree = [leaderPid, ...descendantsOf(leaderPid)]

  signal(-leaderPid, firstSignal)
  await waitUntilDead(tree, graceMs)
  signal(-leaderPid, 'SIGKILL')
  // Group members still dying from that SIGKILL answer kill(pid, 0) for a moment; counting them
  // would inflate the orphan figure the log review reads.
  await waitUntilDead(tree, 300)

  const orphans = tree.filter(hasLiveProcess)

  for (const pid of orphans) signal(pid, 'SIGTERM')
  await waitUntilDead(orphans, 1000)
  for (const pid of orphans.filter(hasLiveProcess)) signal(pid, 'SIGKILL')

  return orphans.length
}
