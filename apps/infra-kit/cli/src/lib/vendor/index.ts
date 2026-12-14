export { sha256 } from './hash'
export {
  buildFilesMap,
  compareToManifest,
  CURRENT_SCHEMA_VERSION,
  hasUnknownSchema,
  MANIFEST_FILE,
  readManifest,
  writeManifest,
} from './manifest'
export type { ManifestDiff, VendorManifest } from './manifest'
/**
 * Read-path barrel for the vendor integrity primitives. This is the SINGLE
 * source of truth for walk/hash/manifest logic, consumed by `vendor check`.
 *
 * IMPORTANT: this barrel intentionally re-exports ONLY the read path, so
 * `vendor check`'s runtime path stays free of any config loader or subprocess.
 * The skip-set constants are an internal detail (`./skip-sets`) used by `walk`.
 */
export { VENDOR_DIR } from './skip-sets'
export { walkVendorTree } from './walk'
