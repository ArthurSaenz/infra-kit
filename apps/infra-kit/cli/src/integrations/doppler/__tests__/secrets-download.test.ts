import { describe, expect, it } from 'vitest'

import {
  DOPPLER_MAX_OUTPUT_BYTES,
  assertDopplerOutputSize,
  assertTokenScope,
  buildDopplerChildEnv,
  parseDopplerSecretsJson,
} from '../secrets-download'

describe('assertDopplerOutputSize', () => {
  it('accepts empty output (shape is validated separately)', () => {
    expect(() => {
      return assertDopplerOutputSize('')
    }).not.toThrow()
  })

  it('accepts typical-sized output', () => {
    expect(() => {
      return assertDopplerOutputSize('FOO=bar\n'.repeat(100))
    }).not.toThrow()
  })

  it('accepts output exactly at the cap', () => {
    const atCap = 'x'.repeat(DOPPLER_MAX_OUTPUT_BYTES)

    expect(() => {
      return assertDopplerOutputSize(atCap)
    }).not.toThrow()
  })

  it('rejects output one byte over the cap', () => {
    const overCap = 'x'.repeat(DOPPLER_MAX_OUTPUT_BYTES + 1)

    expect(() => {
      return assertDopplerOutputSize(overCap)
    }).toThrow(/unexpectedly large output/)
  })

  it('counts bytes not characters (multi-byte unicode)', () => {
    // "💥" is 4 bytes in UTF-8; N copies = 4N bytes. Pick N so bytes > cap but chars < cap.
    const chars = Math.ceil(DOPPLER_MAX_OUTPUT_BYTES / 4) + 1
    const multiByte = '💥'.repeat(chars)

    expect(multiByte.length).toBeLessThan(DOPPLER_MAX_OUTPUT_BYTES)

    expect(() => {
      return assertDopplerOutputSize(multiByte)
    }).toThrow(/unexpectedly large output/)
  })
})

describe('assertTokenScope', () => {
  const payload = (config: string, environment: string): Array<[string, string]> => {
    return [
      ['DOPPLER_CONFIG', config],
      ['DOPPLER_ENVIRONMENT', environment],
      ['API_URL', 'x'],
    ]
  }

  const check = (pairs: Array<[string, string]>, env: string, config: string, independentConfigs: string[] = []) => {
    return () => {
      return assertTokenScope(pairs, { env, config, independentConfigs })
    }
  }

  it('accepts the environment itself, a branch of it, and a listed independent config', () => {
    expect(check(payload('dev', 'dev'), 'dev', 'dev')).not.toThrow()
    expect(check(payload('dev_local', 'dev'), 'dev', 'dev_local')).not.toThrow()

    expect(
      check(payload('observability-prod', 'observability-prod'), 'prod', 'observability-prod', ['observability-prod']),
    ).not.toThrow()
  })

  it('refuses another environment, naming BOTH and the key that would allow it', () => {
    expect(check(payload('prod', 'prod'), 'dev', 'prod')).toThrow(/env "dev" opens Doppler config "prod"/)
    expect(check(payload('prod', 'prod'), 'dev', 'prod')).toThrow(/independentConfigs\.dev/)
    expect(check(payload('prod_ro', 'prod'), 'dev', 'prod_ro')).toThrow(/Refusing/)
  })

  it('believes the payload over the token text', () => {
    expect(check(payload('prod', 'prod'), 'dev', 'dev')).toThrow(/opens Doppler config "prod"/)
  })

  it('without scope keys: loads what was requested as the environment itself, refuses any other config', () => {
    expect(check([['API_URL', 'x']], 'dev', 'dev')).not.toThrow()
    expect(check([['API_URL', 'x']], 'dev', 'prod')).toThrow(/Refusing/)
  })
})

describe('buildDopplerChildEnv', () => {
  it('sets our token and scrubs every inherited Doppler var', () => {
    const childEnv = buildDopplerChildEnv('dp.st.dev.OURS', {
      PATH: '/usr/bin',
      DOPPLER_TOKEN: 'dp.st.INHERITED',
      DOPPLER_PROJECT: 'other-proj',
      DOPPLER_CONFIG: 'prod',
    })

    expect(childEnv.DOPPLER_TOKEN).toBe('dp.st.dev.OURS')
    expect(childEnv).not.toHaveProperty('DOPPLER_PROJECT')
    expect(childEnv).not.toHaveProperty('DOPPLER_CONFIG')
    expect(childEnv.PATH).toBe('/usr/bin')
  })

  it('does not mutate the base env it was given', () => {
    const base = { DOPPLER_CONFIG: 'prod' }

    buildDopplerChildEnv('dp.st.dev.OURS', base)

    expect(base.DOPPLER_CONFIG).toBe('prod')
  })
})

describe('parseDopplerSecretsJson', () => {
  it('parses a flat KEY:value object into ordered pairs (values returned raw)', () => {
    expect(parseDopplerSecretsJson('{"FOO":"bar","BAZ":"a$(x)"}')).toEqual([
      ['FOO', 'bar'],
      ['BAZ', 'a$(x)'],
    ])
  })

  // Regression: the message quoted the first 80 characters — which is where the first secret sits when
  // doppler prints a notice ahead of the JSON.
  it('never quotes the unparseable output, which may hold secret values', () => {
    const leaked = 'notice\n{"API_KEY":"sk-live-123"'

    expect(() => {
      return parseDopplerSecretsJson(leaked)
    }).toThrow(expect.objectContaining({ message: expect.not.stringContaining('sk-live-123') }))
  })

  it('throws on non-JSON output', () => {
    expect(() => {
      return parseDopplerSecretsJson('<html>nope</html>')
    }).toThrow(/non-JSON output/)
  })

  it('throws on a JSON array (wrong shape)', () => {
    expect(() => {
      return parseDopplerSecretsJson('["FOO","bar"]')
    }).toThrow(/unexpected JSON shape/)
  })

  it('throws on an empty object', () => {
    expect(() => {
      return parseDopplerSecretsJson('{}')
    }).toThrow(/empty output/)
  })

  it('throws on an invalid env var name', () => {
    expect(() => {
      return parseDopplerSecretsJson('{"1BAD":"x"}')
    }).toThrow(/invalid env var name/)
  })

  it('throws on a non-string value', () => {
    expect(() => {
      return parseDopplerSecretsJson('{"FOO":123}')
    }).toThrow(/non-string value/)
  })
})
