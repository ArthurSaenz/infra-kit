import { X509Certificate, constants, createPrivateKey } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import tls from 'node:tls'
import type { TLSSocket, TlsOptions } from 'node:tls'

import { runCommand } from 'src/lib/run-command'
import type { RunCommand } from 'src/lib/run-command'

import { IDENTITY_CERT_FILE, IDENTITY_KEY_FILE } from './daemon-files'

/**
 * @fileoverview
 *
 * The machine's key, and the TLS both ends of the daemon's port speak. Certificates are self-signed and no
 * CA is consulted: each side compares the SHA-256 fingerprint of the other's certificate. TLS 1.3 proves
 * possession of the key in the handshake, so a replay or a process squatting on the port fails.
 */

export interface MachineIdentity {
  key: string
  cert: string
  /** SHA-256 of the certificate, as `X509Certificate#fingerprint256` prints it. */
  fingerprint: string
}

export const LOOPBACK = '127.0.0.1'

/** The system's LibreSSL: Node can use a certificate but not create one. */
const OPENSSL = '/usr/bin/openssl'

/** Nobody checks the expiry of a pinned certificate; this only has to outlive the machine. */
const CERTIFICATE_DAYS = '36500'

const OPENSSL_TIMEOUT_MS = 10_000

/** The identity in `dir`; null when a file is absent or the two do not belong together. Throws when unreadable. */
export const readIdentity = (dir: string): MachineIdentity | null => {
  const keyPath = join(dir, IDENTITY_KEY_FILE)
  const certPath = join(dir, IDENTITY_CERT_FILE)

  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) return null

  const key = fs.readFileSync(keyPath, 'utf8')
  const cert = fs.readFileSync(certPath, 'utf8')

  try {
    const certificate = new X509Certificate(cert)

    return certificate.checkPrivateKey(createPrivateKey(key))
      ? { key, cert, fingerprint: certificate.fingerprint256 }
      : null
  } catch {
    return null
  }
}

/** `dir` and the key readable by their owner only, whatever created them. */
const restrictModes = (dir: string): void => {
  fs.chmodSync(dir, 0o700)

  const keyPath = join(dir, IDENTITY_KEY_FILE)

  if (fs.existsSync(keyPath)) fs.chmodSync(keyPath, 0o600)
}

/**
 * The identity in `dir`, created on first use (P-256, self-signed). A pair that does not fit together is
 * replaced: no peer can be holding a fingerprint it still proves.
 */
export const ensureIdentity = async (dir: string, run: RunCommand = runCommand): Promise<MachineIdentity> => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  restrictModes(dir)

  const existing = readIdentity(dir)

  if (existing !== null) return existing

  const keyPath = join(dir, IDENTITY_KEY_FILE)
  const certPath = join(dir, IDENTITY_CERT_FILE)
  const suffix = `.tmp-${process.pid}`

  // prettier-ignore
  const args = [
    'req',
'-x509',
'-newkey',
'ec',
'-pkeyopt',
'ec_paramgen_curve:prime256v1',
'-nodes',
    '-keyout',
`${keyPath}${suffix}`,
'-out',
`${certPath}${suffix}`,
    '-days',
CERTIFICATE_DAYS,
'-subj',
'/CN=infra-kit',
  ]

  try {
    // LibreSSL would create the key readable for everyone; it keeps the mode of a file that is there.
    fs.rmSync(`${keyPath}${suffix}`, { force: true })
    fs.writeFileSync(`${keyPath}${suffix}`, '', { flag: 'wx', mode: 0o600 })

    const { status, stderr } = await run(OPENSSL, args, { timeoutMs: OPENSSL_TIMEOUT_MS })

    if (status !== 0) throw new Error(`could not create the machine certificate: ${stderr.trim()}`)

    fs.renameSync(`${keyPath}${suffix}`, keyPath)
    fs.renameSync(`${certPath}${suffix}`, certPath)
  } finally {
    fs.rmSync(`${keyPath}${suffix}`, { force: true })
    fs.rmSync(`${certPath}${suffix}`, { force: true })
  }

  const created = readIdentity(dir)

  if (created === null) throw new Error('openssl wrote a machine certificate that does not match its key')

  return created
}

/**
 * Server side: ask for a certificate and accept any. The caller compares {@link peerFingerprint} on each
 * request. No session tickets, so every connection proves the key again.
 */
export const pinnedServerOptions = (identity: MachineIdentity): TlsOptions => {
  return {
    key: identity.key,
    cert: identity.cert,
    requestCert: true,
    rejectUnauthorized: false,
    minVersion: 'TLSv1.3',
    secureOptions: constants.SSL_OP_NO_TICKET,
  }
}

/** The fingerprint the peer proved in the handshake; null when it sent no certificate. */
export const peerFingerprint = (socket: TLSSocket): string | null => {
  return socket.getPeerX509Certificate()?.fingerprint256 ?? null
}

export interface ConnectPinnedInput {
  /** What this side proves, and what it expects the server to prove. */
  identity: MachineIdentity
  port: number
  signal: AbortSignal
}

/**
 * Client side: a loopback connection to a server that holds `identity` too. Rejects before a byte is sent
 * when the server proves another key.
 */
export const connectPinned = ({ identity, port, signal }: ConnectPinnedInput): Promise<TLSSocket> => {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: LOOPBACK,
      port,
      key: identity.key,
      cert: identity.cert,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3',
    })

    const abort = (): void => {
      socket.destroy(new Error(`no answer on ${LOOPBACK}:${port}`))
    }

    signal.addEventListener('abort', abort, { once: true })
    socket.once('error', reject)

    socket.once('close', () => {
      signal.removeEventListener('abort', abort)
      reject(new Error(`${LOOPBACK}:${port} closed the connection`))
    })

    socket.once('secureConnect', () => {
      if (peerFingerprint(socket) === identity.fingerprint) resolve(socket)
      else socket.destroy(new Error(`another program answers on ${LOOPBACK}:${port}`))
    })
  })
}
