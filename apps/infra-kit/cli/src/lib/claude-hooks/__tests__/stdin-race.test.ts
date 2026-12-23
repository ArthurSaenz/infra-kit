// A hook can start before its parent has written the event. When fd 0 is non-blocking, a single
// read then throws EAGAIN, and reading that as an empty event denies a legitimate Bash call on a
// closed lane and skips every advisory guard on the open one. A non-blocking FIFO whose writer is
// open but silent makes the race deterministic.
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, constants, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { RunResult } from './helpers/hook-harness'
import { buildIkHook, cleanupHarness, copyLauncher, parseDeny, shimBinDir, tempDir } from './helpers/hook-harness'

const MKFIFO = '/usr/bin/mkfifo'
// Well past node's start-up, so the child is already polling an empty fd 0 when the event lands.
const WRITE_DELAY_MS = 500

let entryPath = ''
let launcher = ''
let env: NodeJS.ProcessEnv = {}

beforeAll(async () => {
  ;({ entryPath } = await buildIkHook())
  launcher = copyLauncher()
  env = { PATH: shimBinDir(entryPath), HOME: tempDir('race-home'), CLAUDE_PROJECT_DIR: tempDir('race-project') }
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

/** Runs `args` with fd 0 on a non-blocking FIFO; `input` arrives after the delay, or never when `null`. */
const runWithLateStdin = (args: readonly string[], input: string | null): Promise<RunResult & { ms: number }> => {
  const fifo = join(tempDir('race-fifo'), 'stdin')

  expect(spawnSync(MKFIFO, [fifo]).status).toBe(0)

  // Reader first: a non-blocking read end opens with no writer, and then the writer open cannot block.
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK)
  const writer = openSync(fifo, constants.O_WRONLY)
  const started = performance.now()

  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: [reader, 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let writerOpen = true

    const closeWriter = (): void => {
      if (!writerOpen) return
      writerOpen = false
      closeSync(writer)
    }

    closeSync(reader)

    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })

    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })

    child.on('error', reject)

    child.on('close', (status, signal) => {
      closeWriter()
      resolvePromise({ status, signal, stdout, stderr, ms: performance.now() - started })
    })

    if (input !== null) {
      setTimeout(() => {
        writeSync(writer, input)
        closeWriter()
      }, WRITE_DELAY_MS)
    }
  })
}

const bashEvent = (command: string): string => {
  return JSON.stringify({ tool_name: 'Bash', tool_input: { command } })
}

describe('stdin that arrives late', () => {
  it('reaches bash-deploy through the launcher and the real ik-hook, which deny on policy', async () => {
    const result = await runWithLateStdin([launcher, 'bash-deploy'], bashEvent('gh run rerun 1'))

    expect(parseDeny(result.stdout)?.reason).toMatch(/^BLOCKED by deploy guard: `gh run rerun`/)
  })

  it('reaches bash-deploy and allows a benign command', async () => {
    const result = await runWithLateStdin([launcher, 'bash-deploy'], bashEvent('git status'))

    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' })
  })

  it('reaches edit-protect through the launcher, which allows a benign path', async () => {
    const event = JSON.stringify({
      tool_name: 'Write',
      tool_input: { file_path: join(env.CLAUDE_PROJECT_DIR!, 'src', 'index.ts') },
    })

    expect(await runWithLateStdin([launcher, 'edit-protect'], event)).toMatchObject({ status: 0, stderr: '' })
  })

  it('reaches bash-advise, which still runs its guards instead of silently allowing', async () => {
    const result = await runWithLateStdin([entryPath, 'bash-advise'], bashEvent('cd apps/client && npm i'))

    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/This is a pnpm workspace/)
  })

  // The read is bounded: a stdin that never arrives ends in each lane's fail direction, well inside
  // the launcher's 10 s spawn budget, instead of hanging.
  it('denies on bash-deploy when stdin never arrives, inside the launcher budget', async () => {
    const result = await runWithLateStdin([launcher, 'bash-deploy'], null)

    expect(parseDeny(result.stdout)?.reason).toMatch(/failing closed/)
    expect(result.ms).toBeLessThan(10_000)
  }, 20_000)

  it('passes on bash-advise when stdin never arrives', async () => {
    const result = await runWithLateStdin([entryPath, 'bash-advise'], null)

    expect(result).toMatchObject({ status: 0, stdout: '' })
    expect(result.ms).toBeLessThan(10_000)
  }, 20_000)
})
