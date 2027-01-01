import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { LOG_MAX_BYTES, createDaemonLog, trimStderrLog } from '../daemon-log'

let dir = ''
let file = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-daemon-log-'))
  file = path.join(dir, 'daemon.log')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('createDaemonLog', () => {
  it('appends one JSON object per line to a private file', () => {
    const log = createDaemonLog(file, () => {
      return new Date(0)
    })

    log('started', { port: 1 })
    log('refused')

    expect(fs.readFileSync(file, 'utf8')).toBe(
      '{"time":"1970-01-01T00:00:00.000Z","event":"started","port":1}\n{"time":"1970-01-01T00:00:00.000Z","event":"refused"}\n',
    )

    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it('moves a full file aside and keeps one old file', () => {
    fs.writeFileSync(file, 'x'.repeat(LOG_MAX_BYTES))
    createDaemonLog(file)('started')

    expect(fs.statSync(`${file}.1`).size).toBe(LOG_MAX_BYTES)
    expect(fs.statSync(file).size).toBeLessThan(200)
  })

  it('does not throw when it cannot write', () => {
    expect(() => {
      createDaemonLog(path.join(dir, 'gone', 'daemon.log'))('started')
    }).not.toThrow()
  })
})

describe('trimStderrLog', () => {
  it('empties a file past the limit, and leaves a smaller or missing one', () => {
    trimStderrLog(file)
    fs.writeFileSync(file, 'short')
    trimStderrLog(file)
    expect(fs.readFileSync(file, 'utf8')).toBe('short')

    fs.writeFileSync(file, 'x'.repeat(LOG_MAX_BYTES + 1))
    trimStderrLog(file)
    expect(fs.statSync(file).size).toBe(0)
  })
})
