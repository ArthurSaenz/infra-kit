import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  EVENT_FUNCTIONS_MANIFEST,
  WEB_FUNCTION_DIST_ENTRY,
  WEB_FUNCTION_SOURCE_ENTRY,
  detectBackendRuntime,
} from '../backend-runtime'

let packageDir = ''

const writeMarker = (relativePath: string): void => {
  const filePath = path.join(packageDir, ...relativePath.split('/'))

  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, '')
}

beforeEach(() => {
  packageDir = mkdtempSync(path.join(tmpdir(), 'config-backend-runtime-'))
})

afterEach(() => {
  rmSync(packageDir, { force: true, recursive: true })
})

describe('detectBackendRuntime', () => {
  it('reports event for a package with only serverless.yml', () => {
    writeMarker(EVENT_FUNCTIONS_MANIFEST)

    expect(detectBackendRuntime(packageDir)).toBe('event')
  })

  it('reports web for a package with only the server entry', () => {
    writeMarker(WEB_FUNCTION_SOURCE_ENTRY)

    expect(detectBackendRuntime(packageDir)).toBe('web')
  })

  it('reports mixed for a package with both files', () => {
    writeMarker(EVENT_FUNCTIONS_MANIFEST)
    writeMarker(WEB_FUNCTION_SOURCE_ENTRY)

    expect(detectBackendRuntime(packageDir)).toBe('mixed')
  })

  it('reports null for a package with neither file', () => {
    expect(detectBackendRuntime(packageDir)).toBeNull()
  })

  it('does not read the compiled entry as a marker', () => {
    writeMarker(WEB_FUNCTION_DIST_ENTRY)

    expect(detectBackendRuntime(packageDir)).toBeNull()
  })
})

describe('web Function entry constants', () => {
  it('the dist entry is the compiled source entry under an outDir of dist and a rootDir of src', () => {
    expect(WEB_FUNCTION_DIST_ENTRY).toBe(WEB_FUNCTION_SOURCE_ENTRY.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js'))
  })
})
