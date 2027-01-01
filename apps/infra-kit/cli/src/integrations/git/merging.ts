import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { $ } from 'zx'

/** Puts the worktree on a commit without a branch. */
export const checkoutDetached = async (cwd: string, sha: string): Promise<void> => {
  await $({ cwd, quiet: true })`git checkout --detach ${sha}`
}

/** Merges a commit and commits the result. A conflict rejects with git's output on the error. */
export const mergeAndCommit = async (cwd: string, sha: string, message: string): Promise<void> => {
  await $({ cwd, quiet: true })`git merge ${sha} --no-edit -m ${message}`
}

/** Merges a commit and stops before the commit. Never rejects: the caller reads the state it left. */
export const startMerge = async (cwd: string, sha: string, message: string): Promise<void> => {
  await $({ cwd, quiet: true })`git merge --no-commit ${sha} -m ${message}`.catch(() => {
    return undefined
  })
}

/** The names of the conflicted paths. */
export const listUnmergedPaths = async (cwd: string): Promise<string[]> => {
  const result = await $({ cwd, quiet: true })`git diff --name-only --diff-filter=U`

  return result.stdout
    .split('\n')
    .map((line) => {
      return line.trim()
    })
    .filter((line) => {
      return line.length > 0
    })
}

/** The content of a file in a commit. Rejects when the commit has no such file. */
export const readFileAtCommit = async (cwd: string, sha: string, file: string): Promise<string> => {
  const object = `${sha}:${file}`

  return (await $({ cwd, quiet: true })`git show ${object}`).stdout
}

export const stageFile = async (cwd: string, file: string): Promise<void> => {
  await $({ cwd, quiet: true })`git add -- ${file}`
}

export type UnattendedCommitResult = { ok: true } | { ok: false; timedOut: true } | { ok: false; error: unknown }

/** `git commit` that can never wait on a human: no terminal prompt, no stdin, no controlling TTY. */
// `detached` puts git in its own session and process group, so a hook or a gpg pinentry that opens
// `/dev/tty` fails instead of hanging the run, and a hook that hangs anyway is killed as a group at
// the timeout.
// `message` is the whole one: without `-m` git takes MERGE_MSG, which a resolver could have edited and
// which lists the conflicts as comments.
export const commitUnattended = async (
  cwd: string,
  message: string,
  timeoutMs: number,
): Promise<UnattendedCommitResult> => {
  const commit = $({
    cwd,
    quiet: true,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })`git commit --cleanup=strip -m ${message}`

  let timedOut = false

  const timer = setTimeout(() => {
    timedOut = true

    const pid = commit.child?.pid

    try {
      if (pid) process.kill(-pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }, timeoutMs)

  try {
    await commit

    return { ok: true }
  } catch (error) {
    if (!timedOut) return { ok: false, error }

    // A git killed mid-commit leaves its index lock behind, which would fail every later commit here
    // with "index.lock exists".
    const lock = (await $({ cwd, quiet: true })`git rev-parse --git-path index.lock`).stdout.trim()

    await fs.rm(path.resolve(cwd, lock), { force: true })

    return { ok: false, timedOut: true }
  } finally {
    clearTimeout(timer)
  }
}
