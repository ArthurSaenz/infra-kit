import { checkClaudeInChrome, hasChromeEnabledByDefault } from 'src/lib/claude-chrome'

import type { InitEntry } from '../init-report'

/**
 * Claude in Chrome, reported and never configured: both halves (the native host and the
 * "Enabled by default" choice) belong to Claude Code's `/chrome`, whose state file a running session
 * rewrites whole — so the only safe hand-off is the command a human runs.
 */
export const chromeEntry = (): InitEntry => {
  const host = checkClaudeInChrome()

  if (host.status === 'skip') return { step: 'chrome', outcome: 'skipped', message: host.message, level: 'debug' }

  if (host.status !== 'pass') {
    return {
      step: 'chrome',
      outcome: 'manual',
      message: `${host.message}, then choose "Enabled by default"`,
      level: 'info',
    }
  }

  if (!hasChromeEnabledByDefault()) {
    return {
      step: 'chrome',
      outcome: 'manual',
      message:
        'Claude in Chrome is set up but off by default — run `/chrome` inside Claude Code and choose "Enabled by default"',
      level: 'info',
    }
  }

  return {
    step: 'chrome',
    outcome: 'unchanged',
    message: 'Claude in Chrome is set up and enabled by default',
    level: 'debug',
  }
}
