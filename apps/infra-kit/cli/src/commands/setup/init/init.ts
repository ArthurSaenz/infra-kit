import packageJson from '../../../../package.json' with { type: 'json' }
import { resolveGitRootForWrites } from './agent-files'
import { InitStepError } from './init-report'
import type { InitEntry, InitReport, InitStepName, InitStepSink } from './init-report'
import { stampUserGlobalSchema } from './stamp-user-config'
import { chromeEntry } from './steps/chrome'
import { gateDisagreementEntries, syncPluginPointer } from './steps/claude-plugin'
import { reseedUserProjectConfig, seedUserGlobalConfig } from './steps/config-seed'
import { checkAgentGuidance } from './steps/guidance'
import { syncMcpProxies } from './steps/mcp-proxies'
import { MIGRATIONS_CHECKED, removeRetiredWarmCacheRoot, runConfigMigrations } from './steps/migrations'
import { renameProdObservability } from './steps/prod-name'
import { shellEntries, writeShellBlock, writeZshenvBlock } from './steps/shell-files'
import { tightenTokenStorePerms } from './steps/token-perms'
import { syncWorktreeScaffold } from './steps/worktree-scaffold'

/** Run one step, tagging anything it throws with which step it was. */
const withStep = async <T>(step: InitStepName, body: () => Promise<T> | T): Promise<T> => {
  try {
    return await body()
  } catch (err) {
    throw new InitStepError(step, err)
  }
}

/**
 * Append infra-kit shell functions to .zshrc, migrate any legacy `infra-kit.yml`
 * config layers to JSON, normalize existing JSON configs from the old IDE structure
 * (strip the removed `ide.config.mode`), convert a legacy factory `vendor.config.ts`
 * to `vendor.json`, and seed the user-global config at ~/.infra-kit/infra-kit.json on
 * first run.
 *
 * Idempotent: a subsequent run replaces the existing zshrc block in place,
 * has nothing left to migrate or normalize, and leaves the REAL config files
 * (infra-kit.json / vendor.json) untouched — but the annotated `.example.jsonc`
 * reference files are refreshed on every run so they always reflect the current schema.
 *
 * Returns the report; `onStep` is notified as each entry happens.
 *
 * @example
 * // CLI: `infra-kit setup --skip-tools` (the additive half on its own; flagless `setup` runs it too)
 * // INFO: Added infra-kit shell functions to /Users/me/.zshrc
 * // INFO: Wrote user-global config to /Users/me/.infra-kit/infra-kit.json (see …/infra-kit.example.jsonc …)
 * // INFO: Run `source ~/.zshrc` or open a new terminal to activate.
 */
// Why both a return value AND a sink: the return value is what a `--json` caller reads, and the streaming
// sink is what keeps the CLI's lines interleaved with the ones its libraries print (`✓ Migrated …`, the
// two skip announcements) exactly where they have always been. A trailing replay would reorder them.
export const initCore = async (onStep?: InitStepSink): Promise<InitReport> => {
  const report: InitReport = []

  const record = (...entries: InitEntry[]): void => {
    for (const entry of entries) {
      report.push(entry)
      onStep?.(entry)
    }
  }

  await withStep('zshrc', () => {
    record(writeShellBlock())
  })

  await withStep('zshenv', () => {
    record(writeZshenvBlock())
  })

  await withStep('migrations', async () => {
    await runConfigMigrations()
    removeRetiredWarmCacheRoot()
    record(MIGRATIONS_CHECKED)
  })

  await withStep('user-config', async () => {
    record(seedUserGlobalConfig())
    // After the seed, so a machine's first `setup` leaves its new stub already stamped.
    await stampUserGlobalSchema(packageJson.version)
  })

  // Best-effort, non-fatal, repo-gated, READ-ONLY: report whether the agent-instruction files
  // (root AND every workspace package) match this CLI, and name the `audit --fix` that refreshes
  // them. A no-op outside an infra-kit repo (gated on `resolveInfraKitRoot`: the blocks render
  // config-derived content, so `infra-kit.json` is a real precondition for THEM).
  const guidanceRoot = await withStep('guidance', async () => {
    const { entries, root } = await checkAgentGuidance()

    record(...entries)

    return root
  })

  // A SEPARATE, weaker gate for the plugin steps: they write `.claude/settings.json`,
  // drive `claude plugin install` and read `.mcp.json`, and none of the three reads
  // `infra-kit.json` — so gating them on it was incidental coupling that made a fresh
  // repo impossible to set up. One `resolveGitRootForWrites` for all three, because
  // `syncPluginPointer`'s contract binds pointer ↔ installation ↔ leftover-key verdict to ONE
  // project: `--scope project` must record exactly what the pointer names.
  //
  // The announcing variant, and this is the ONLY call to it: the four-step skip is `initCore`'s line
  // to print, so the bare predicate stays silent for `doctor`, which only reads it.
  const gitRoot = await withStep('plugin-pointer', async () => {
    return resolveGitRootForWrites()
  })

  record(...gateDisagreementEntries(gitRoot, guidanceRoot))

  // Same root as the plugin steps above (never `getProjectRoot`'s worktree-local toplevel — see
  // resolveGitRoot's comment in lib/git-root) — gitRoot === null means the shared gate already
  // refused and announced the four-step skip, so this step contributes nothing of its own.
  await withStep('worktrees', async () => {
    record(...(await syncWorktreeScaffold(gitRoot)))
  })

  await withStep('plugin-pointer', async () => {
    await syncPluginPointer(gitRoot, record)
  })

  await withStep('mcp-proxies', async () => {
    record(...(await syncMcpProxies(gitRoot)))
  })

  // Close the legacy-yml migration gap so a single `dx-init` leaves EVERY example current.
  await withStep('project-config', async () => {
    record(...(await reseedUserProjectConfig(gitRoot)))
  })

  await withStep('prod-name', async () => {
    record(...(await renameProdObservability(gitRoot)))
  })

  await withStep('token-perms', async () => {
    record(await tightenTokenStorePerms())
  })

  await withStep('chrome', () => {
    record(chromeEntry())
  })

  record(...shellEntries())

  return report
}
