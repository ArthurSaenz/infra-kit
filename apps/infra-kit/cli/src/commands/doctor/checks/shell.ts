import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getProjectRoot } from 'src/integrations/git/git-utils'
import { MARKER_END, MARKER_START, buildShellBlock, buildZshenvBlock } from 'src/lib/shell-block'

import type { CheckResult } from '../check-result'

/**
 * Freshness of one marker-delimited rc block: present, and byte-equal to what `setup` would write today.
 * `what` is the phrase the messages use for the block ("shell" / "session-env"); the file is always
 * read from the home directory. Blind spot shared by both callers: a `/etc/zshenv`-set `ZDOTDIR` makes
 * zsh read `$ZDOTDIR/<file>` instead, so "up to date" here can be true while the block never runs.
 */
const checkManagedRcBlock = (name: string, file: string, what: string, expected: string): CheckResult => {
  const rcPath = path.join(os.homedir(), file)
  const run = ['infra-kit setup --skip-tools']

  if (!fs.existsSync(rcPath)) {
    return { name, status: 'fail', message: `~/${file} not found`, run }
  }

  const content = fs.readFileSync(rcPath, 'utf-8')
  const startIdx = content.indexOf(MARKER_START)
  const endIdx = content.indexOf(MARKER_END)

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { name, status: 'fail', message: `infra-kit ${what} block missing from ~/${file}`, run }
  }

  const installedBlock = content.slice(startIdx, endIdx + MARKER_END.length).trim()

  if (installedBlock !== expected.trim()) {
    return { name, status: 'fail', message: `infra-kit ${what} block in ~/${file} is out of date`, run }
  }

  return { name, status: 'pass', message: `infra-kit ${what} block in ~/${file} is up to date` }
}

export const checkZshrcInitialized = (): CheckResult => {
  return checkManagedRcBlock('zshrc init block', '.zshrc', 'shell', buildShellBlock())
}

export const checkZshenvInitialized = (): CheckResult => {
  return checkManagedRcBlock('zshenv session block', '.zshenv', 'session-env', buildZshenvBlock())
}

export const checkPnpmWorkspaceVirtualStore = async (): Promise<CheckResult> => {
  const name = 'pnpm virtualStoreType'

  try {
    const root = await getProjectRoot()
    const yamlPath = path.join(root, 'pnpm-workspace.yaml')

    if (!fs.existsSync(yamlPath)) {
      return { name, status: 'fail', message: `pnpm-workspace.yaml not found at ${yamlPath}` }
    }

    const content = fs.readFileSync(yamlPath, 'utf-8')
    // eslint-disable-next-line sonarjs/super-linear-regex -- the input is a local file the user owns, not untrusted text
    const current = /^\s*virtualStoreType\s*:\s*['"]?global['"]?\s*$/m
    // The pre-pnpm-13 spelling; pnpm 12 still reads it.
    // eslint-disable-next-line sonarjs/super-linear-regex -- same local file
    const legacy = /^\s*enableGlobalVirtualStore\s*:\s*true\s*$/m
    const enabled = current.test(content) || legacy.test(content)

    if (!enabled) {
      return {
        name,
        status: 'fail',
        message: 'virtualStoreType: global is missing in pnpm-workspace.yaml',
      }
    }

    return { name, status: 'pass', message: 'virtualStoreType: global is set' }
  } catch (err) {
    return {
      name,
      status: 'fail',
      message: `Failed to read pnpm-workspace.yaml: ${(err as Error).message}`,
    }
  }
}
