import { describe, expect, it } from 'vitest'

import { launchAgentPath, readLaunchAgentEnvironment, renderLaunchAgent } from 'src/integrations/launchd'
import { parseLaunchdProgramArguments } from 'src/integrations/portless/service-file'

const spec = {
  label: 'dev.infra-kit.test',
  programArguments: ['/Users/a & b/"node"', "/Users/a & b/it's <daemon>.mjs", '--port=1'],
  environment: { PATH: '/opt/a & b/bin:/usr/bin', OTHER: '<x>' },
  stderrPath: '/Users/a & b/err.log',
}

describe('renderLaunchAgent', () => {
  it('round-trips argv and environment through the readers, special characters included', () => {
    const plist = renderLaunchAgent(spec)

    expect(parseLaunchdProgramArguments(plist)).toEqual(spec.programArguments)
    expect(readLaunchAgentEnvironment(plist)).toEqual(spec.environment)
  })

  it('starts at login, restarts after an exit, and keeps the service’s own children alive', () => {
    const plist = renderLaunchAgent(spec)

    for (const key of ['RunAtLoad', 'KeepAlive', 'AbandonProcessGroup']) {
      expect(plist).toMatch(new RegExp(`<key>${key}</key>\\s*<true/>`))
    }
  })

  it('carries the comment only when there is one', () => {
    expect(renderLaunchAgent(spec)).not.toContain('<!--')
    expect(renderLaunchAgent({ ...spec, comment: 'a note' })).toContain('<!-- a note -->')
  })

  it('reads an empty environment from a plist without one', () => {
    expect(readLaunchAgentEnvironment('<plist/>')).toEqual({})
  })

  it('puts the file where launchd loads it at login', () => {
    expect(launchAgentPath('/Users/ada', 'x.y')).toBe('/Users/ada/Library/LaunchAgents/x.y.plist')
  })
})
