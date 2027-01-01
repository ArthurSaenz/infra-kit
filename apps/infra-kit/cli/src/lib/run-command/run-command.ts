import { execFile } from 'node:child_process'

export interface RunCommandOptions {
  /** The child gets SIGKILL after this long. */
  timeoutMs: number
  /** The child's whole environment; omit to inherit this process's. */
  env?: NodeJS.ProcessEnv
}

export interface CommandResult {
  /** The exit code; null when a signal ended the child or it never started. */
  status: number | null
  stdout: string
  stderr: string
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  options: RunCommandOptions,
) => Promise<CommandResult>

const describeFailure = (error: Error & { killed?: boolean }, timeoutMs: number): string => {
  return error.killed ? `no exit after ${Math.round(timeoutMs / 1000)}s` : error.message
}

/**
 * Run a program without a shell and report how it ended. Never rejects: a missing binary or a timeout is a
 * `null` status with the reason in `stderr`.
 *
 * @example
 * await runCommand('/bin/echo', ['hi'], { timeoutMs: 1000 }) // => { status: 0, stdout: 'hi\n', stderr: '' }
 */
export const runCommand: RunCommand = (command, args, { timeoutMs, env }) => {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: timeoutMs, killSignal: 'SIGKILL', env }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ status: 0, stdout, stderr })
      } else if (typeof error.code === 'number') {
        resolve({ status: error.code, stdout, stderr })
      } else {
        resolve({ status: null, stdout, stderr: [stderr.trim(), describeFailure(error, timeoutMs)].join('\n').trim() })
      }
    })
  })
}
