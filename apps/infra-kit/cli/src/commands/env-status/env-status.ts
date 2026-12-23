import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import {
  ENV_LOAD_FILE,
  INFRA_KIT_ENV_CONFIG_VAR,
  INFRA_KIT_ENV_LOADED_AT_VAR,
  INFRA_KIT_ENV_PROJECT_VAR,
  INFRA_KIT_SESSION_VAR,
  getSessionCacheDir,
  parseVarNamesFromEnvFile,
} from 'src/lib/constants'
import { logger } from 'src/lib/logger'
import { defineMcpTool, textContent } from 'src/types'

/**
 * Report which env is currently loaded in the terminal session. Pure local
 * introspection: reads only `process.env` + the cached env-load.sh — it makes NO
 * Doppler call (use `doctor` for auth/CLI checks), so it works offline and never
 * hangs.
 */
export const envStatus = async () => {
  logger.info('Environment session status:')

  // Check session-loaded vars — getSessionCacheDir() throws if INFRA_KIT_SESSION is unset
  const cacheDir = getSessionCacheDir()

  const sessionId = process.env[INFRA_KIT_SESSION_VAR]!
  const envLoadPath = path.join(cacheDir, ENV_LOAD_FILE)

  let sessionLoadedCount = 0
  let sessionTotalCount = 0

  const sessionConfig = process.env[INFRA_KIT_ENV_CONFIG_VAR] ?? null
  // The payload's own scope, not our name for it: `prod` may have been read from `prod_observability`.
  const sessionDopplerConfig = sessionConfig ? (process.env.DOPPLER_CONFIG ?? null) : null
  const sessionProject = process.env[INFRA_KIT_ENV_PROJECT_VAR] ?? null
  const sessionLoadedAt = process.env[INFRA_KIT_ENV_LOADED_AT_VAR] ?? null

  if (sessionConfig) {
    const varNames = parseVarNamesFromEnvFile(envLoadPath)

    if (varNames.length > 0) {
      sessionTotalCount = varNames.length

      sessionLoadedCount = varNames.filter((v) => {
        return v in process.env
      }).length
    }

    const loadedAtDisplay = sessionLoadedAt?.replace(/\.\d{3}Z$/, '') ?? null

    logger.info(
      `  ${sessionConfig}: ${sessionLoadedCount} of ${sessionTotalCount} vars loaded (project: ${sessionProject}, Doppler config: ${sessionDopplerConfig}, loadedAt: ${loadedAtDisplay}, session: ${sessionId})\n`,
    )

    if (sessionTotalCount > 0 && sessionLoadedCount < sessionTotalCount) {
      const missing = sessionTotalCount - sessionLoadedCount

      logger.warn(
        `  ${missing} cached var(s) are not present in the current process — env-load needs to be re-sourced, or vars were unset manually.`,
      )
    }
  } else {
    logger.info(`  Session ${sessionId}: no env loaded\n`)
  }

  const structuredContent = {
    sessionId,
    sessionLoadedCount,
    sessionTotalCount,
    sessionConfig,
    sessionDopplerConfig,
    sessionProject,
    sessionLoadedAt,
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
    'Report which Doppler project/config is currently loaded in the terminal session, when it was loaded, and how many variables are cached. Pure local introspection — makes NO Doppler call (use doctor for auth). Read-only — use env-load / env-clear to change the terminal session. Over MCP this reflects the session file as of this call — the server re-reads it before every tool.',
  inputSchema: {},
  outputSchema: {
    sessionId: z.string().describe('Current terminal session ID'),
    sessionLoadedCount: z.number().describe('Number of cached vars active in the current session'),
    sessionTotalCount: z.number().describe('Total number of cached var names'),
    sessionConfig: z.string().nullable().describe('Environment name of the loaded session'),
    sessionDopplerConfig: z
      .string()
      .nullable()
      .describe('Doppler config the loaded variables came from — "prod" may read "prod_observability"'),
    sessionProject: z.string().nullable().describe('Doppler project name of the loaded session'),
    sessionLoadedAt: z.string().nullable().describe('ISO 8601 timestamp of when the env was loaded'),
  },
  handler: envStatus,
})
