import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import {
  ENV_CLEAR_FILE,
  ENV_LOAD_FILE,
  INFRA_KIT_ENV_CONFIG_VAR,
  INFRA_KIT_ENV_LOADED_AT_VAR,
  INFRA_KIT_ENV_PROJECT_VAR,
  INFRA_KIT_SESSION_VAR,
  getSessionCacheDir,
  parseUnsetNamesFromEnvFile,
  parseVarNamesFromEnvFile,
} from 'src/lib/constants'
import { logger } from 'src/lib/logger'
import { readShellEnv } from 'src/lib/session-env'
import { defineMcpTool, textContent } from 'src/types'

/** The names the session file loads — or, after an `env-clear`, the names it unsets. */
const readSessionVarNames = (cacheDir: string): string[] => {
  const loaded = parseVarNamesFromEnvFile(path.join(cacheDir, ENV_LOAD_FILE))
  const names = loaded.length > 0 ? loaded : parseUnsetNamesFromEnvFile(path.join(cacheDir, ENV_CLEAR_FILE))

  return [...new Set(names)]
}

const countPresent = (names: string[], env: NodeJS.ProcessEnv): number => {
  return names.filter((name) => {
    return name in env
  }).length
}

const logShellState = (shellEnv: NodeJS.ProcessEnv, sessionId: string, varNames: string[]): void => {
  const config = shellEnv[INFRA_KIT_ENV_CONFIG_VAR]

  if (!config) {
    logger.info(`  This shell: no env loaded (session: ${sessionId})\n`)

    return
  }

  const loadedAt = shellEnv[INFRA_KIT_ENV_LOADED_AT_VAR]?.replace(/\.\d{3}Z$/, '') ?? null
  const present = countPresent(varNames, shellEnv)

  logger.info(
    `  This shell: ${config}, ${present} of ${varNames.length} vars loaded (project: ${shellEnv[INFRA_KIT_ENV_PROJECT_VAR] ?? null}, Doppler config: ${shellEnv.DOPPLER_CONFIG ?? null}, loadedAt: ${loadedAt}, session: ${sessionId})\n`,
  )
}

/** Says how the shell differs from what infra-kit commands get, and the command that closes the gap. `info`, so `--json` keeps stderr empty. */
const logShellDrift = (shellEnv: NodeJS.ProcessEnv, varNames: string[]): void => {
  const shellConfig = shellEnv[INFRA_KIT_ENV_CONFIG_VAR]
  const sessionConfig = process.env[INFRA_KIT_ENV_CONFIG_VAR]

  if (!sessionConfig) {
    if (shellConfig) {
      logger.info(
        `  infra-kit commands run with no env, but this shell still has ${shellConfig} — open a new terminal.`,
      )
    }

    return
  }

  const missing = varNames.length - countPresent(varNames, shellEnv)

  const isSameLoad =
    shellConfig === sessionConfig && shellEnv[INFRA_KIT_ENV_LOADED_AT_VAR] === process.env[INFRA_KIT_ENV_LOADED_AT_VAR]

  if (!isSameLoad) {
    logger.info(
      `  infra-kit commands and new shells get ${sessionConfig}, but this shell does not have that load — run \`env-load -c ${sessionConfig}\` (without \`ik\`) to apply it here.`,
    )
  } else if (missing > 0) {
    logger.info(`  ${missing} loaded var(s) were unset in this shell — run \`env-load -c ${sessionConfig}\` again.`)
  }
}

/**
 * Report which env the calling shell has, and which one infra-kit commands in this session get. The two
 * differ after an `ik env-load`: the CLI overlays the session file on its own process, never on the shell.
 * Pure local introspection — it makes NO Doppler call (use `doctor` for auth/CLI checks), so it works
 * offline and never hangs.
 */
export const envStatus = async () => {
  logger.info('Environment session status:')

  // Throws if INFRA_KIT_SESSION is unset
  const cacheDir = getSessionCacheDir()
  const sessionId = process.env[INFRA_KIT_SESSION_VAR]!
  const shellEnv = readShellEnv()
  const varNames = readSessionVarNames(cacheDir)

  logShellState(shellEnv, sessionId, varNames)
  logShellDrift(shellEnv, varNames)

  const sessionConfig = process.env[INFRA_KIT_ENV_CONFIG_VAR] ?? null
  const shellConfig = shellEnv[INFRA_KIT_ENV_CONFIG_VAR] ?? null

  const structuredContent = {
    sessionId,
    sessionLoadedCount: sessionConfig ? countPresent(varNames, process.env) : 0,
    sessionTotalCount: sessionConfig ? varNames.length : 0,
    sessionConfig,
    // The payload's own scope, not our name for it: `dev` may have been read from `dev_local`.
    sessionDopplerConfig: sessionConfig ? (process.env.DOPPLER_CONFIG ?? null) : null,
    sessionProject: process.env[INFRA_KIT_ENV_PROJECT_VAR] ?? null,
    sessionLoadedAt: process.env[INFRA_KIT_ENV_LOADED_AT_VAR] ?? null,
    shellConfig,
    shellLoadedCount: shellConfig ? countPresent(varNames, shellEnv) : 0,
  }

  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

// MCP Tool Registration
export const envStatusMcpTool = defineMcpTool({
  name: 'env-status',
  description:
    'Report which Doppler project/config infra-kit commands in this terminal session get (session* fields), and which one the calling shell itself has (shell* fields) — they differ when a load was written but not sourced. Pure local introspection — makes NO Doppler call (use doctor for auth). Read-only — use env-load / env-clear to change the terminal session. Over MCP this reflects the session file as of this call — the server re-reads it before every tool.',
  inputSchema: {},
  outputSchema: {
    sessionId: z.string().describe('Current terminal session ID'),
    sessionLoadedCount: z.number().describe('Number of cached vars infra-kit commands in this session get'),
    sessionTotalCount: z.number().describe('Total number of cached var names'),
    sessionConfig: z.string().nullable().describe('Environment name of the loaded session'),
    sessionDopplerConfig: z
      .string()
      .nullable()
      .describe('Doppler config the loaded variables came from — "dev" may be read from "dev_local"'),
    sessionProject: z.string().nullable().describe('Doppler project name of the loaded session'),
    sessionLoadedAt: z.string().nullable().describe('ISO 8601 timestamp of when the env was loaded'),
    shellConfig: z.string().nullable().describe('Environment name the calling shell itself has; null when none'),
    shellLoadedCount: z.number().describe('Number of cached vars present in the calling shell itself'),
  },
  handler: envStatus,
})
