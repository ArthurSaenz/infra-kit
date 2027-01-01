import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { jsonOutput } from 'src/lib/json-output'
import { logger } from 'src/lib/logger'

import { progressLine, reportProgress } from '../progress'

const PASSED = { index: 12, total: 35, branch: 'release/v1.2.3', outcome: 'passed', durationMs: 48_200 }

describe('progress', () => {
  afterEach(() => {
    jsonOutput.enabled = false
    vi.restoreAllMocks()
  })

  it('names the position, the branch, the outcome and the seconds', () => {
    expect(progressLine(PASSED)).toBe('[12/35] release/v1.2.3 passed (48s)')
  })

  it('goes to stderr under --json, where the info log is muted', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const info = vi.spyOn(logger, 'info').mockReturnValue(undefined)

    jsonOutput.enabled = true
    reportProgress(PASSED)

    expect(stderr).toHaveBeenCalledExactlyOnceWith('[12/35] release/v1.2.3 passed (48s)\n')
    expect(info).not.toHaveBeenCalled()
  })

  it('goes to the log in a human run', () => {
    const info = vi.spyOn(logger, 'info').mockReturnValue(undefined)

    reportProgress(PASSED)

    expect(info).toHaveBeenCalledExactlyOnceWith('[12/35] release/v1.2.3 passed (48s)')
  })
})
