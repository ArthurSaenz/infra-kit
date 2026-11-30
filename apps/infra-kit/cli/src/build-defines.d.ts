/**
 * This package's `version`, substituted at build time by esbuild's `define` (`scripts/build.js`) and
 * under vitest by the same `define` in `vitest.config.ts`. A compile-time constant instead of a
 * package.json import: the lean `ik-hook` lane chunks must not carry the whole manifest.
 */
declare const __INFRA_KIT_VERSION__: string
