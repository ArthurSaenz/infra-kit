#!/usr/bin/env node
// Freezes what one `ik-hook` build prints for each closed-lane case, and what the current launcher hands
// the harness for it: `__fixtures__/protocol-lines.v1.json`, the old-bin side of AC13. A launcher that
// stops understanding these bytes breaks every teammate whose CLI has not auto-updated yet.
//
//   node scripts/claude-hooks/capture-protocol-lines.mjs                 # the working tree's dist/ (run `pnpm run build` first)
//   node scripts/claude-hooks/capture-protocol-lines.mjs --ik-hook <bin> # e.g. a smoke install's real shim
//
// Deterministic: path-free cases, no CLAUDE_PROJECT_DIR, no timestamps. Re-running on the same bin
// rewrites the same bytes.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import {
  PROTOCOL_CASES,
  PROTOCOL_LINES_PATH,
} from '../../apps/infra-kit/cli/src/lib/claude-hooks/__tests__/helpers/node-harness.ts'

const CLI_ROOT = resolve(import.meta.dirname, '../../apps/infra-kit/cli')
const LAUNCHER = join(CLI_ROOT, 'resources/claude-hooks/ik-hook-launcher.mjs')

const { values } = parseArgs({ options: { 'ik-hook': { type: 'string' }, source: { type: 'string' } } })

const scratch = mkdtempSync(join(tmpdir(), 'ik-hook-capture-'))

/** A PATH dir whose `ik-hook` is the bin under capture: the given executable, or node on dist/. */
const binDir = () => {
  const dir = join(scratch, 'bin')
  const target = values['ik-hook'] ?? null

  mkdirSync(dir)
  writeFileSync(
    join(dir, 'ik-hook'),
    target === null
      ? `#!/bin/sh\nexec "${process.execPath}" "${join(CLI_ROOT, 'dist/ik-hook.js')}" "$@"\n`
      : `#!/bin/sh\nexec "${resolve(target)}" "$@"\n`,
  )
  chmodSync(join(dir, 'ik-hook'), 0o755)

  return dir
}

const run = (command, args, input, path) => {
  const result = spawnSync(command, args, {
    input,
    encoding: 'utf8',
    cwd: scratch,
    env: { PATH: `${path}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: scratch },
    timeout: 30_000,
  })

  if (result.error) throw result.error

  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

try {
  const path = binDir()

  const cases = PROTOCOL_CASES.map((protocolCase) => {
    const bin = run(join(path, 'ik-hook'), [protocolCase.lane], protocolCase.event, path)

    if (bin.status !== 0 || !bin.stdout.startsWith('{"ikHook":1,')) {
      throw new Error(
        `${protocolCase.lane} / ${protocolCase.name}: no protocol line — is this an ik-hook build?\n${JSON.stringify(bin)}`,
      )
    }

    const harness = run(process.execPath, [LAUNCHER, protocolCase.lane], protocolCase.event, path)

    return { ...protocolCase, bin, harness }
  })

  const fixture = {
    header: {
      about:
        'AC13, new launcher -> old bin: the exact stdout, stderr and exit of a released ik-hook for every closed-lane case, and what the launcher made of it. launcher-compat.test.ts replays `bin` through a stub ik-hook and requires the current launcher to print `harness`.',
      capturedFrom:
        values.source ??
        (values['ik-hook'] ? 'an installed ik-hook shim' : 'apps/infra-kit/cli/dist/ik-hook.js (working tree)'),
      recapture:
        'Captured from the working-tree build because no release ships ik-hook yet. Re-capture from the published tarball of the FIRST release that ships ik-hook: download the published infra-kit and @slip-stream-kit/config tarballs of that version into one directory (`npm pack infra-kit@<version> @slip-stream-kit/config@<version>`), install them with `apps/infra-kit/cli/scripts/smoke-global-install.sh --tarball-dir <that dir> --keep <dir>`, then run `node scripts/claude-hooks/capture-protocol-lines.mjs --ik-hook <dir>/pnpm-home/bin/ik-hook --source "infra-kit@<version> tarball"`. Later releases append protocol-lines.v<N>.json only when the bin output changes; never edit a frozen file.',
      command: 'node scripts/claude-hooks/capture-protocol-lines.mjs',
    },
    cases,
  }

  writeFileSync(PROTOCOL_LINES_PATH, `${JSON.stringify(fixture, null, 2)}\n`)
  console.log(`wrote ${cases.length} cases to ${PROTOCOL_LINES_PATH}`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
