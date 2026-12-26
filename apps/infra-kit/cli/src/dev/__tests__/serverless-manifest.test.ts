import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readServerlessManifest, splitHandler } from '../serverless-manifest.js'

let dir = ''

const write = (yaml: string): void => {
  writeFileSync(join(dir, 'serverless.yml'), yaml)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'manifest-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('splitHandler', () => {
  it('splits the module from the export', () => {
    expect(splitHandler('dist/a/job.run')).toEqual({ filepath: 'dist/a/job', exportName: 'run' })
    expect(splitHandler('')).toEqual({ filepath: '', exportName: '' })
  })
})

describe('readServerlessManifest', () => {
  it('reads the functions with the provider defaults', () => {
    write(
      'provider:\n  timeout: 9\n  environment:\n    A: a\nfunctions:\n  job:\n    handler: dist/job.run\n    timeout: 3\n    events:\n      - schedule: rate(1 hour)\n  bare:\n',
    )

    expect(readServerlessManifest(dir)).toEqual({
      timeout: 9,
      environment: { A: 'a' },
      functions: [
        {
          name: 'job',
          handler: 'dist/job.run',
          events: [{ schedule: 'rate(1 hour)' }],
          timeout: 3,
          environment: {},
        },
        { name: 'bare', handler: undefined, events: [], timeout: undefined, environment: {} },
      ],
    })
  })

  it('has no functions when the key is absent', () => {
    write('service: x\n')

    expect(readServerlessManifest(dir).functions).toEqual([])
  })

  it.each([
    ['broken YAML', 'functions: [\n'],
    ['functions as a list', 'functions:\n  - a\n'],
  ])('throws and names the file: %s', (_label, yaml) => {
    write(yaml)

    expect(() => {
      return readServerlessManifest(dir)
    }).toThrow(join(dir, 'serverless.yml'))
  })

  it('throws for a missing file', () => {
    expect(() => {
      return readServerlessManifest(dir)
    }).toThrow('cannot read')
  })
})
