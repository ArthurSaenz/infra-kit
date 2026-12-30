import fs from 'node:fs'
import path from 'node:path'

import { getCacheRoot } from 'src/lib/constants'

import type { InitEntry } from '../init-report'
import {
  migrateConfigShapes,
  migrateFactoryConfigToJson,
  migrateLegacyConfig,
  migrateUserGlobalConfigFilename,
} from '../migrate-config'

/**
 * The four migrations announce their own conversions and the cache reaper is silent, so this step
 * has nothing of its own to print.
 */
export const MIGRATIONS_CHECKED: InitEntry = {
  step: 'migrations',
  outcome: 'unchanged',
  message:
    'Config migrations checked (legacy yml layers, user-global filename, ide structure, factory config, retired project cache)',
  level: 'silent',
}

/**
 * `<cacheRoot>/projects/` held per-project warm copies of `env-load.sh` — secrets on disk — whose only
 * sweeper was the retired env auto-load. Nothing reads the dir any more, so it is removed outright.
 */
export const removeRetiredWarmCacheRoot = (): void => {
  fs.rmSync(path.join(getCacheRoot(), 'projects'), { recursive: true, force: true })
}

/**
 * Three file-existence one-shots, then the shared shape pipeline — in the one order that works.
 */
export const runConfigMigrations = async (): Promise<void> => {
  // Convert any legacy infra-kit.yml config layers to JSON before seeding, so a
  // migrated infra-kit.json is not re-seeded as an empty stub.
  await migrateLegacyConfig()

  // Rename a legacy user-global config.json → infra-kit.json (single canonical
  // filename). MUST run before seeding: otherwise the seeder checks the new name,
  // doesn't find it, and writes an empty stub that shadows the user's real config.
  await migrateUserGlobalConfigFilename()

  // Strip every retired shape from the JSON layers — the same registry the loader applies on
  // read, run here across all layers at once. AFTER the filename rename: outside a project it
  // addresses ~/.infra-kit/infra-kit.json by that fixed name.
  await migrateConfigShapes()

  // Convert a legacy machine-local factory config from executable TS
  // (~/.infra-kit/vendor.config.ts) to static JSON (~/.infra-kit/vendor.json).
  // Independent of the infra-kit.json layers; grouped with the other migrations.
  await migrateFactoryConfigToJson()
}
