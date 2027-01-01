import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runCommand } from 'src/lib/run-command'

import { ensureIdentity, readIdentity } from '../identity'

let root = ''
let dir = ''

const keyFile = (): string => {
  return path.join(dir, 'identity.key')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-identity-'))
  dir = path.join(root, 'daemon')
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('ensureIdentity', () => {
  it('creates a P-256 key that only the user can read, and reuses it', async () => {
    const created = await ensureIdentity(dir)

    expect(new X509Certificate(created.cert).publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(keyFile()).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(dir).sort()).toEqual(['identity.crt', 'identity.key'])
    expect(await ensureIdentity(dir)).toEqual(created)
  })

  it('tightens modes that something loosened', async () => {
    await ensureIdentity(dir)
    // eslint-disable-next-line sonarjs/file-permissions -- the loose mode under test
    fs.chmodSync(dir, 0o755)
    // eslint-disable-next-line sonarjs/file-permissions -- the loose mode under test
    fs.chmodSync(keyFile(), 0o644)
    await ensureIdentity(dir)

    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(keyFile()).mode & 0o777).toBe(0o600)
  })

  it('replaces a key that does not belong to the certificate', async () => {
    const first = await ensureIdentity(dir)
    const other = await ensureIdentity(path.join(root, 'other'))

    fs.writeFileSync(keyFile(), other.key)
    expect(readIdentity(dir)).toBeNull()

    const replaced = await ensureIdentity(dir)

    expect(replaced.fingerprint).not.toBe(first.fingerprint)
    expect(readIdentity(dir)).toEqual(replaced)
  })

  it('never lets another user read the key, not even while openssl writes it', async () => {
    const modes: number[] = []

    await ensureIdentity(dir, async (command, args, options) => {
      const target = args[args.indexOf('-keyout') + 1]!

      if (fs.existsSync(target)) modes.push(fs.statSync(target).mode & 0o777)

      const result = await runCommand(command, args, options)

      modes.push(fs.statSync(target).mode & 0o777)

      return result
    })

    expect(modes).toEqual([0o600, 0o600])
  })

  it('leaves no half-written key when openssl fails', async () => {
    const failing = ensureIdentity(dir, async (_command, args) => {
      fs.writeFileSync(args[args.indexOf('-keyout') + 1]!, 'partial')

      return { status: 1, stdout: '', stderr: 'unable to write' }
    })

    await expect(failing).rejects.toThrow('could not create the machine certificate: unable to write')
    expect(fs.readdirSync(dir)).toEqual([])
  })
})
