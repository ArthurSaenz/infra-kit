#!/usr/bin/env node
// The hashbang must stay on line 1: this entry is published as the `ik-hook` bin and the pnpm shim
// execs it directly. Static imports stay limited to the event, verdict and lane-table modules plus
// node builtins: every Bash and Edit call pays for this file's load, and a lane's code loads only
// when that lane runs.
import { Buffer } from 'node:buffer'
import { readSync } from 'node:fs'
import process from 'node:process'

import { parseEvent } from 'src/lib/claude-hooks/event'
import { LANE_NAMES, laneSpec, matchesLaneName } from 'src/lib/claude-hooks/lane-table'
import type { LaneName } from 'src/lib/claude-hooks/lane-table'
import { renderClosed, renderOpen } from 'src/lib/claude-hooks/verdict'
import type { HookOutput, LaneModule } from 'src/lib/claude-hooks/verdict'

const EXIT_USAGE = 64
const EXIT_INTERNAL = 70

// One loader per lane, so esbuild emits each lane as its own lazy chunk and a broken advisory chunk
// cannot reach the deploy lane's process.
const LANE_LOADERS: Record<LaneName, () => Promise<LaneModule>> = {
  'bash-deploy': () => {
    return import('src/lib/claude-hooks/lanes/bash-deploy')
  },
  'bash-advise': () => {
    return import('src/lib/claude-hooks/lanes/bash-advise')
  },
  'edit-protect': () => {
    return import('src/lib/claude-hooks/lanes/edit-protect')
  },
  'edit-check': () => {
    return import('src/lib/claude-hooks/lanes/edit-check')
  },
  'subagent-qa': () => {
    return import('src/lib/claude-hooks/lanes/subagent-qa')
  },
}

const USAGE = `usage: ik-hook <lane> | ik-hook --lanes\nlanes: ${LANE_NAMES.join(', ')}\n`

const STDIN_DEADLINE_MS = 3_000

// fd 0 can be a non-blocking pipe this process reaches before the parent writes it: a single read
// throws EAGAIN, and an empty event would deny on a closed lane and skip every guard on an open one.
// Poll to EOF, bounded so a stdin that never arrives still ends in the lane's fail direction, inside
// the launcher's 10 s budget. Textually parallel to `readStdin` in the launcher resource, which may
// have no relative import, so the two cannot share a module.
const readStdin = (): string => {
  const chunks: Buffer[] = []
  const buffer = Buffer.alloc(65_536)
  const pause = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + STDIN_DEADLINE_MS
  let bytes = -1

  while (bytes !== 0) {
    try {
      bytes = readSync(0, buffer)
      chunks.push(Buffer.from(buffer.subarray(0, bytes)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN' || Date.now() > deadline) break
      Atomics.wait(pause, 0, 0, 5)
    }
  }

  return Buffer.concat(chunks).toString('utf8')
}

const runLane = async (lane: LaneName): Promise<HookOutput> => {
  // Loaded before stdin is read, so a long-running lane never imports from a global install an
  // update has replaced mid-run.
  const laneModule = await LANE_LOADERS[lane]()
  const projectDir = process.env.CLAUDE_PROJECT_DIR

  const verdict = await laneModule.run(parseEvent(readStdin()), {
    lane,
    projectDir: projectDir === undefined || projectDir === '' ? null : projectDir,
  })

  return laneSpec(lane).direction === 'closed' ? renderClosed(lane, verdict) : renderOpen(verdict)
}

const main = async (argv: readonly string[]): Promise<number> => {
  if (argv.length === 1 && argv[0] === '--lanes') {
    process.stdout.write(`${LANE_NAMES.join('\n')}\n`)

    return 0
  }

  const lane = argv[0]

  if (argv.length !== 1 || lane === undefined || !matchesLaneName(lane)) {
    process.stderr.write(lane === undefined || argv.length !== 1 ? USAGE : `ik-hook: unknown lane "${lane}"\n${USAGE}`)

    return EXIT_USAGE
  }

  try {
    const output = await runLane(lane)

    process.stdout.write(output.stdout)
    process.stderr.write(output.stderr)

    return output.exitCode
  } catch (error) {
    process.stderr.write(`ik-hook ${lane}: internal error: ${(error as Error)?.message ?? String(error)}\n`)

    return EXIT_INTERNAL
  }
}

// `exitCode`, not `exit()`: stdout may be a pipe, and an explicit exit can cut the protocol line short.
void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
})
