import fs from 'node:fs'
import path from 'node:path'

import { getInfraKitConfig } from 'src/lib/infra-kit-config'
import { reconcileMcpProxies } from 'src/lib/plugin-pointer/mcp-proxy-registration'
import type { McpProxyReconcileResult } from 'src/lib/plugin-pointer/mcp-proxy-registration'
import { trackedWrites } from 'src/lib/tracked-writes'

import { withheldWriteEntry } from '../init-report'
import type { InitEntry } from '../init-report'

const proxyEntry = (root: string, result: McpProxyReconcileResult): InitEntry[] => {
  const relative = path.relative(root, result.path)

  if (result.status !== 'ok' && result.status !== 'failed') {
    return [
      {
        step: 'mcp-proxies',
        outcome: 'warned',
        message: `  ${relative} could not be read as JSON — ik-mcp entries not synced`,
        level: 'warn',
      },
    ]
  }

  // The reconciler reports what it DECIDED per entry; `failed` means the write of those decisions
  // did not land, so echoing them as "updated" would describe a file that did not change.
  if (result.status === 'failed') {
    return [
      {
        step: 'mcp-proxies',
        outcome: 'warned',
        message: `  ${relative} could not be written — ik-mcp entries not synced`,
        level: 'warn',
      },
    ]
  }

  const entries: InitEntry[] = []

  for (const entry of result.entries) {
    if (entry.status === 'written') {
      entries.push({
        step: 'mcp-proxies',
        outcome: 'written',
        message: `  updated   ${relative} — ik-mcp "${entry.name}"`,
        level: 'info',
      })
    } else if (entry.status === 'conflict' || entry.status === 'stale') {
      entries.push({ step: 'mcp-proxies', outcome: 'warned', message: `  ${entry.message}`, level: 'warn' })
    }
  }

  return entries
}

/** The read-only reconcile's verdicts: `drifted` is the write a human has to make, the rest as usual. */
const withheldProxyEntries = (root: string, result: McpProxyReconcileResult): InitEntry[] => {
  const drifted = result.entries.filter((entry) => {
    return entry.status === 'drifted'
  })

  const rest = result.entries.filter((entry) => {
    return entry.status !== 'drifted'
  })

  const others = proxyEntry(root, { ...result, entries: rest })

  if (result.status !== 'ok' || drifted.length === 0) return others

  const names = drifted.map((entry) => {
    return `ik-mcp "${entry.name}"`
  })

  return [...others, withheldWriteEntry('mcp-proxies', root, path.relative(root, result.path), names)]
}

/**
 * Derive one `.mcp.json` entry per `mcp.<name>` in the project config, in its OWN step.
 *
 * Kept out of `syncPluginPointer`'s `try` (`steps/claude-plugin.ts`) on purpose: that catch labels everything
 * `plugin-pointer`, and `syncPluginPointer` deliberately does not need an `infra-kit.json` at all —
 * so a bad `mcp` block, or no config, must cost this step alone and never the plugin install.
 */
// Absent or invalid config is a NO-OP that reports, never a reconcile: an empty derived set is
// indistinguishable from "every server was removed", so it must not reach the writer.
export const syncMcpProxies = async (root: string | null): Promise<InitEntry[]> => {
  if (root === null) return []

  // No project config at all is the guidance gate's warning, already printed exactly once; this
  // step stays silent so `setup` in a non-infra-kit repo does not warn twice about one fact.
  if (!fs.existsSync(path.join(root, 'infra-kit.json'))) {
    return [
      {
        step: 'mcp-proxies',
        outcome: 'skipped',
        message: 'no infra-kit.json — no ik-mcp entries to derive',
        level: 'silent',
      },
    ]
  }

  let proxies: Awaited<ReturnType<typeof getInfraKitConfig>>['mcp']

  try {
    proxies = (await getInfraKitConfig()).mcp
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const firstLine = message.split('\n')[0] ?? message

    // Under `--unattended` the loader withholds its own rewrite of a retired shape, so a load failure
    // is usually that withheld migration: say so with the command, not as an opaque warning.
    if (trackedWrites.withheld) {
      return [withheldWriteEntry('mcp-proxies', root, 'infra-kit.json', [`a config fix or migration (${firstLine})`])]
    }

    return [
      {
        step: 'mcp-proxies',
        outcome: 'warned',
        message: `  ik-mcp entries not synced — infra-kit.json could not be loaded (${firstLine})`,
        level: 'warn',
      },
    ]
  }

  if (!proxies || Object.keys(proxies).length === 0) return []

  if (trackedWrites.withheld) {
    return withheldProxyEntries(root, reconcileMcpProxies({ projectRoot: root, proxies, write: false }))
  }

  return proxyEntry(root, reconcileMcpProxies({ projectRoot: root, proxies, write: true }))
}
