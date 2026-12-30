import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { seedCreatedMessage, seedUserProjectConfig } from 'src/lib/config-bootstrap'
import { CONFIG_STUB, buildUserGlobalExample, buildVendorExample } from 'src/lib/config-templates'
import { getInfraKitConfigPaths } from 'src/lib/infra-kit-config'
import { logger } from 'src/lib/logger'

import type { InitEntry } from '../init-report'

/**
 * Seed the user-global config on first run and (re)write the annotated reference
 * files. The real `~/.infra-kit/infra-kit.json` (empty `{}`) is written only when
 * absent so user edits are preserved. The non-loaded `.example.jsonc` reference
 * files (`infra-kit.example.jsonc` + `vendor.example.jsonc`) are rewritten on EVERY
 * run so existing users always get the current, complete schema documentation.
 *
 * Deliberately seeds NO real `vendor.json` — that is scaffolded by
 * `infra-kit vendor config --init` (a stub here would block `--init`, trip the
 * factory migration's no-overwrite guard, and fail the schema's `targets.min(1)`).
 *
 * @example
 * seedUserGlobalConfig()
 * // first call:  writes ~/.infra-kit/infra-kit.json ({}) + both .example.jsonc files
 * // later calls: leaves infra-kit.json alone, refreshes both .example.jsonc files
 */
export const seedUserGlobalConfig = (): InitEntry => {
  const userConfigDir = path.join(os.homedir(), '.infra-kit')
  const userConfigPath = path.join(userConfigDir, 'infra-kit.json')

  fs.mkdirSync(userConfigDir, { recursive: true })

  // Reference examples are non-loaded docs — always refresh them so re-running init
  // delivers the current schema (and the newly-added vendor example) to existing users.
  fs.writeFileSync(path.join(userConfigDir, 'infra-kit.example.jsonc'), buildUserGlobalExample(), 'utf-8')
  fs.writeFileSync(path.join(userConfigDir, 'vendor.example.jsonc'), buildVendorExample(), 'utf-8')

  if (fs.existsSync(userConfigPath)) {
    return {
      step: 'user-config',
      outcome: 'unchanged',
      message: `User-global config already present at ${userConfigPath} (refreshed reference examples)`,
      level: 'info',
    }
  }

  fs.writeFileSync(userConfigPath, CONFIG_STUB, 'utf-8')

  return {
    step: 'user-config',
    outcome: 'written',
    message: `Wrote user-global config to ${userConfigPath} (see the sibling .example.jsonc files for reference)`,
    level: 'info',
  }
}

/**
 * Re-run the layer-3 seed at the END of `initCore`, closing the legacy-yml migration gap.
 *
 * Re-evaluates the preAction gate itself and drives the UNGATED `seedUserProjectConfig`, so it
 * honours `INFRA_KIT_NO_SEED` by hand. Any failure (no git repo, no project config, an unwritable
 * `$HOME`) degrades to a debug line — seeding a reference file must never fail `initCore`. Separate
 * from {@link seedUserGlobalConfig}, which keeps its layer-2-only duty and stays sync.
 *
 * @example
 * await reseedUserProjectConfig()
 * // after a legacy infra-kit.yml migration:
 * // INFO: Created ~/.infra-kit/projects/api/infra-kit.json — see …/infra-kit.example.jsonc …
 */
// Why this exists at all: the per-command seed lives in the program's preAction hook, which
// evaluates its "is this an infra-kit repo?" gate (does `<repo-root>/infra-kit.json` exist?)
// BEFORE the action body runs. On the legacy-yml migration path `initCore` itself CREATES that file
// (`migrateLegacyConfig`), so the gate had already declined and this very run would otherwise
// leave the layer-3 example unwritten — self-healing only on the user's next command. Re-running
// the gate here makes one `dx-init` enough.
//
// Why the ungated primitive: `ensureUserProjectConfig()` is an ENTRY-BOUNDARY primitive whose
// once-per-process guard has ALREADY fired in preAction, so calling it here would be a silent
// no-op — unusable as a re-seed hook. Its ungated replacement does not read `INFRA_KIT_NO_SEED`,
// so without the check above the kill switch would be airtight on every path EXCEPT `initCore`.
export const reseedUserProjectConfig = async (gitRoot: string | null): Promise<InitEntry[]> => {
  if (process.env.INFRA_KIT_NO_SEED) return [projectConfigSkip('skipped', 'INFRA_KIT_NO_SEED is set')]

  // Outside a repo there is no project to seed for — the same gate the plugin steps took, and a skip
  // rather than the loader's "not a git repository" throw, which would read as a failure.
  if (gitRoot === null) return [projectConfigSkip('skipped', 'not inside a git repository')]

  try {
    const paths = await getInfraKitConfigPaths()

    // The same D2 gate the preAction seed applies — re-evaluated now that the migrations have run.
    if (!fs.existsSync(paths.main)) return [projectConfigSkip('skipped', `no project config at ${paths.main}`)]

    const result = await seedUserProjectConfig(paths)

    if (!result.createdConfig) return [projectConfigSkip('unchanged', 'the user-project config was already present')]

    return [{ step: 'project-config', outcome: 'written', message: seedCreatedMessage(result), level: 'info' }]
  } catch (err) {
    // Kept as a raw logger call rather than routed through an entry: the `err` OBJECT is the whole point
    // of this line, and an entry carries a message string. The entry beside it reports the outcome.
    logger.debug({ err, msg: 'Skipped seeding the user-project config (init).' })

    return [projectConfigSkip('warned', err instanceof Error ? err.message : String(err))]
  }
}

/**
 * Every reason the layer-3 reseed does nothing is silent on the CLI, exactly as it has always been —
 * but the reasons differ in outcome: a gate that declined did not run, a config already present ran
 * and found nothing to do, and a throw is a best-effort failure.
 */
const projectConfigSkip = (outcome: 'skipped' | 'unchanged' | 'warned', why: string): InitEntry => {
  return {
    step: 'project-config',
    outcome,
    message: `Skipped seeding the user-project config — ${why}`,
    level: 'silent',
  }
}
