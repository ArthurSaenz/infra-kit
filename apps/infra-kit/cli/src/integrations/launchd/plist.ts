import { join } from 'node:path'

import { xmlUnescape } from 'src/integrations/portless/service-file'

export interface LaunchAgentSpec {
  label: string
  /** The interpreter first, then the script and its flags. */
  programArguments: readonly string[]
  environment: Readonly<Record<string, string>>
  /** Where launchd sends stderr: the only trace of a program that dies before it can log. */
  stderrPath: string
  /** Free text kept in the file as an XML comment; launchd ignores it. */
  comment?: string
}

/** Where a per-user agent must live for launchd to load it at login. */
export const launchAgentPath = (home: string, label: string): string => {
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`)
}

/** The inverse of `xmlUnescape`, so the readers in `integrations/portless/service-file` accept what this writes. */
const xmlEscape = (value: string): string => {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * A LaunchAgent that starts at login and again after every exit. `AbandonProcessGroup` keeps launchd from
 * killing what the service started when the service itself is restarted.
 */
export const renderLaunchAgent = (spec: LaunchAgentSpec): string => {
  const programArguments = spec.programArguments.map((argument) => {
    return `    <string>${xmlEscape(argument)}</string>`
  })

  const environment = Object.entries(spec.environment).flatMap(([name, value]) => {
    return [`    <key>${xmlEscape(name)}</key>`, `    <string>${xmlEscape(value)}</string>`]
  })

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    ...(spec.comment === undefined ? [] : [`<!-- ${spec.comment} -->`]),
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(spec.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArguments,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...environment,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>AbandonProcessGroup</key>',
    '  <true/>',
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(spec.stderrPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/**
 * `EnvironmentVariables` of a plist {@link renderLaunchAgent} wrote; empty when it has none.
 *
 * @example
 * readLaunchAgentEnvironment(renderLaunchAgent({ ...spec, environment: { PATH: '/bin' } })) // => { PATH: '/bin' }
 */
export const readLaunchAgentEnvironment = (plist: string): Record<string, string> => {
  const block = plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)?.[1] ?? ''

  return Object.fromEntries(
    [...block.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)].map((match) => {
      return [xmlUnescape(match[1]!), xmlUnescape(match[2]!)]
    }),
  )
}
