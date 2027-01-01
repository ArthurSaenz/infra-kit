import process from 'node:process'
import { describe, expect, it } from 'vitest'

import { runCommand } from 'src/lib/run-command'

const node = (script: string, timeoutMs = 20_000, env?: NodeJS.ProcessEnv) => {
  return runCommand(process.execPath, ['-e', script], { timeoutMs, env })
}

describe('runCommand', () => {
  it('reports the exit code and both streams', async () => {
    expect(await node('console.log("out"); console.error("err"); process.exitCode = 7')).toEqual({
      status: 7,
      stdout: 'out\n',
      stderr: 'err\n',
    })
  })

  it('gives the child exactly the environment it was handed', async () => {
    const { stdout } = await node('console.log(process.env.HOME ?? "none", process.env.ONLY)', 20_000, { ONLY: 'this' })

    expect(stdout).toBe('none this\n')
  })

  it('resolves with a null status and a reason for a hung child and for a missing binary', async () => {
    const hung = await node('for (;;) {}', 300)

    expect(hung).toMatchObject({ status: null, stderr: 'no exit after 0s' })

    const missing = await runCommand('/nowhere/binary', [], { timeoutMs: 1000 })

    expect(missing.status).toBeNull()
    expect(missing.stderr).toContain('ENOENT')
  })
})
