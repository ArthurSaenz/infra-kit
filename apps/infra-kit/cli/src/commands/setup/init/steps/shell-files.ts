import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { atomicWriteFileSync } from 'src/lib/constants'
import { upsertManagedBlock } from 'src/lib/managed-block'
import { MARKER_END, MARKER_START, buildShellBody, buildZshenvBody, removeExistingBlock } from 'src/lib/shell-block'
import { trackedWrites } from 'src/lib/tracked-writes'

import { SHELL_ACTIVATION_REMINDER, withheldWriteEntry } from '../init-report'
import type { InitEntry, InitStepName } from '../init-report'

/** The nearest directory at or above `dir` holding a `.git`, or null. */
const enclosingGitRoot = (dir: string): string | null => {
  const parent = path.dirname(dir)

  if (fs.existsSync(path.join(dir, '.git'))) return dir

  return parent === dir ? null : enclosingGitRoot(parent)
}

/**
 * Under `setup --unattended`, the verdict for a dotfile write before it happens: `unchanged` when the
 * bytes would not change (no write, no mtime churn), `manual` when the file — through any symlink —
 * lives in a git repository (a dotfiles checkout), and null when the write may go ahead.
 */
const unattendedDotfileVerdict = (
  step: InitStepName,
  filePath: string,
  current: string | null,
  updated: string,
): InitEntry | null => {
  if (!trackedWrites.withheld) return null

  if (current === updated) {
    return { step, outcome: 'unchanged', message: `Managed block in ${filePath} is up to date`, level: 'debug' }
  }

  let target = filePath

  try {
    target = fs.realpathSync(filePath)
  } catch {
    // Absent: a new file is created at `filePath` itself, so that is where the repo question is asked.
  }

  const repo = enclosingGitRoot(path.dirname(target))

  if (repo === null) return null

  // The rerun runs from $HOME, never from `repo`: inside the dotfiles checkout, setup would take it for
  // a project and write its `.claude/settings.json`.
  return withheldWriteEntry(step, os.homedir(), target, ['the infra-kit block updated'])
}

const readIfExists = (filePath: string): string | null => {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : null
}

/**
 * Strip any prior block (current or legacy markers) anywhere in the file, then append a fresh block at
 * end-of-file via the shared managed-block utility — the historical `removeExistingBlock` + append
 * behavior, now centralized.
 */
export const writeShellBlock = (): InitEntry => {
  const zshrcPath = path.join(os.homedir(), '.zshrc')
  const current = readIfExists(zshrcPath)
  const existing = current === null ? '' : removeExistingBlock(current)

  const updated = upsertManagedBlock({
    content: existing,
    body: buildShellBody(),
    startMarker: MARKER_START,
    endMarker: MARKER_END,
    placement: 'append-end',
  })

  const withheld = unattendedDotfileVerdict('zshrc', zshrcPath, current, updated)

  if (withheld !== null) return withheld

  // Atomic: a truncate-then-write killed midway (or read by a concurrent `setup --auto`) loses the
  // user's whole rc file.
  atomicWriteFileSync(zshrcPath, updated)

  return {
    step: 'zshrc',
    outcome: 'written',
    message: `Added infra-kit shell functions to ${zshrcPath}`,
    level: 'info',
  }
}

/**
 * Upsert the session-env block in `~/.zshenv`. Unlike {@link writeShellBlock} there is no legacy
 * strip — `.zshenv` never carried an infra-kit block — and placement is the default replace-in-place:
 * a first install lands at end-of-file, so a user's own `export XDG_CACHE_HOME=…` above it is
 * honoured, and later runs keep whatever position the user moved it to.
 */
export const writeZshenvBlock = (): InitEntry => {
  const zshenvPath = path.join(os.homedir(), '.zshenv')
  const current = readIfExists(zshenvPath)

  const updated = upsertManagedBlock({
    content: current ?? '',
    body: buildZshenvBody(),
    startMarker: MARKER_START,
    endMarker: MARKER_END,
  })

  const withheld = unattendedDotfileVerdict('zshenv', zshenvPath, current, updated)

  if (withheld !== null) return withheld

  atomicWriteFileSync(zshenvPath, updated)

  return {
    step: 'zshenv',
    outcome: 'written',
    message: `Added infra-kit session-env block to ${zshenvPath}`,
    level: 'info',
  }
}

/**
 * The shell integration is zsh-only (it lives in ~/.zshrc and ~/.zshenv, and the zshenv block leans on
 * zsh globbing), so a non-zsh login shell is warned about non-fatally rather than left with a silent
 * no-op block.
 */
export const shellEntries = (): InitEntry[] => {
  const shell = process.env.SHELL ?? ''
  const entries: InitEntry[] = []

  if (!shell.includes('zsh')) {
    entries.push({
      step: 'shell',
      outcome: 'warned',
      message: `Your login shell ($SHELL=${shell || 'unset'}) is not zsh. The infra-kit shell integration (env-load/env-clear) is zsh-only and won't activate in bash/fish.`,
      level: 'warn',
    })
  }

  // `unchanged` because that is what it reports: the running shell keeps its old environment until the
  // user sources the file this run just wrote.
  entries.push({ step: 'shell', outcome: 'unchanged', message: SHELL_ACTIVATION_REMINDER, level: 'info' })

  return entries
}
