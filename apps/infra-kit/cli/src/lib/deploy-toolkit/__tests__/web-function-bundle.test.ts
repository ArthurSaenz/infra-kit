import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { bundleWebFunction } from '../web-function-bundle'

const execFileAsync = promisify(execFile)

let appDir: string

beforeEach(async () => {
  appDir = await fs.mkdtemp(path.join(os.tmpdir(), 'web-function-bundle-'))
})

afterEach(async () => {
  await fs.rm(appDir, { recursive: true, force: true })
})

const write = async (relative: string, content: string) => {
  const file = path.join(appDir, relative)

  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
}

/** A server entry with a sibling module and a CommonJS dependency that require()s a builtin, as fastify does. */
const writeFixture = async () => {
  await write(
    'node_modules/cjs-dep/package.json',
    JSON.stringify({ name: 'cjs-dep', version: '1.0.0', main: 'index.js' }),
  )

  await write('node_modules/cjs-dep/index.js', "const os = require('node:os')\nmodule.exports = { eol: os.EOL }\n")
  await write('src/controllers_server/greet.ts', "export const greet = (): string => 'hello'\n")

  await write(
    'src/controllers_server/server.ts',
    [
      "import cjs from 'cjs-dep'",
      "import { greet } from './greet'",
      '',
      'declare const __BUILD_ID__: string',
      '',
      'console.log(JSON.stringify({ buildId: __BUILD_ID__, greet: greet(), eol: cjs.eol }))',
      '',
    ].join('\n'),
  )
}

describe('bundleWebFunction', () => {
  it('bundles the server entry into one runnable ESM file with its map, the buildId and a module package.json', async () => {
    await writeFixture()

    const outDir = path.join(appDir, 'out')

    await bundleWebFunction({ appDir, buildId: 'abcdef123456', outDir })

    expect((await fs.readdir(outDir)).sort()).toEqual(['index.js', 'index.js.map', 'package.json'])
    expect(await fs.readFile(path.join(outDir, 'package.json'), 'utf-8')).toBe('{"type":"module"}\n')

    const bundle = await fs.readFile(path.join(outDir, 'index.js'), 'utf-8')

    expect(bundle).not.toContain('__BUILD_ID__')
    expect(bundle).toContain('"abcdef123456"')
    expect(bundle).toContain('createRequire(import.meta.url)')
    expect(bundle).toContain('//# sourceMappingURL=index.js.map')

    // Running it proves the ESM format, the inlined sibling, and require() for the CommonJS dependency.
    const { stdout } = await execFileAsync(process.execPath, [path.join(outDir, 'index.js')])

    expect(JSON.parse(stdout)).toEqual({ buildId: 'abcdef123456', greet: 'hello', eol: os.EOL })
  })

  it('names the entry when the bundle fails', async () => {
    await expect(
      bundleWebFunction({ appDir, buildId: 'abcdef123456', outDir: path.join(appDir, 'out') }),
    ).rejects.toThrow(`Bundle ${path.join(appDir, 'src', 'controllers_server', 'server.ts')} failed`)
  })
})
