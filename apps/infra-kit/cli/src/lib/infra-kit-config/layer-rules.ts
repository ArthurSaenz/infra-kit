import { agentMode } from 'src/lib/agent-mode'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'

import { SUPPORTED_CONFIG_VERSION } from './config-schema'

/** Which file a config layer comes from, as the refusals name it. */
export interface LayerSource {
  label: string
  path: string
  required: boolean
  /** The `~/.infra-kit/infra-kit.json` layer, the only one that may carry a machine-level key. */
  isGlobal?: boolean
}

/**
 * Why `mcp` cannot live in this layer, and where the two things a developer might have wanted go
 * instead: the project file for a shared server, Claude Code's own local scope for a machine-only
 * override (which shadows the project entry by name and needs no infra-kit involvement).
 */
export const buildMcpLayerRejectionMessage = (layer: LayerSource): string => {
  return [
    `"mcp" is not allowed in ${layer.label} (${layer.path}): it feeds the committed .mcp.json, so a per-machine copy would replace the project's servers for everyone.`,
    'Move the block to the project infra-kit.json and run `infra-kit setup`.',
    'For a machine-only override of one server (e.g. a local fork), use Claude Code directly:',
    '  claude mcp add --scope local <name> -- ik-mcp --name <name> --env <VAR> ... -- <command> <args>',
    '(local scope shadows the project entry by name; `claude mcp list` will show a same-name conflict warning, which is expected).',
  ].join('\n')
}

const buildVendorSourceLayerRejectionMessage = (layer: LayerSource): string => {
  return [
    `"vendorSource" is not allowed in ${layer.label} (${layer.path}): only the committed project file may mark a repository as the \`vendor sync\` source. In the machine-wide file it would make every repository on this machine a source; in a per-project override it would make this machine disagree with every other clone.`,
    "Move the block to the source repository's own infra-kit.json and commit it there.",
  ].join('\n')
}

const buildVendorTargetLayerRejectionMessage = (layer: LayerSource): string => {
  return [
    `"vendorTarget" is not allowed in ${layer.label} (${layer.path}): \`vendor sync\` reads it from the target repository's committed infra-kit.json only, so a per-machine copy would never be seen and would only make this clone disagree with the others.`,
    "Move the block to the target repository's own infra-kit.json and commit it there.",
  ].join('\n')
}

const buildAuditLayerRejectionMessage = (layer: LayerSource): string => {
  return [
    `"audit" is not allowed in ${layer.label} (${layer.path}): the root audit gates CI, so a per-machine copy would make this machine pass or fail a different check list than CI.`,
    'Move the block to the project infra-kit.json and commit it there.',
  ].join('\n')
}

const buildConfigVersionLayerRejectionMessage = (layer: LayerSource): string => {
  return (
    `"configVersion" is not allowed in ${layer.label} (${layer.path}): it versions the committed project file's shape, so a per-machine copy would describe nothing. ` +
    `Remove it from this file.`
  )
}

const buildAliasRepoLayerRejectionMessage = (layer: LayerSource): string => {
  return [
    `"aliasRepo" is not allowed in ${layer.label} (${layer.path}): the vite and Playwright helpers read it from the project infra-kit.json only, so a per-machine copy would register a dev host they never aim at.`,
    'Move it to the project infra-kit.json and commit it there.',
  ].join('\n')
}

const buildGitFlowLayerRejectionMessage = (layer: LayerSource): string => {
  return [
    `"gitFlow" is not allowed in ${layer.label} (${layer.path}): it decides which branch every teammate's releases are cut from and delivered through, so a per-machine copy would ship this clone's releases down a different branch than everyone else's.`,
    'Move it to the project infra-kit.json and commit it there.',
  ].join('\n')
}

const buildHeavySlotsLayerRejectionMessage = (layer: LayerSource): string => {
  return [
    `"heavySlots" is not allowed in ${layer.label} (${layer.path}): it counts the heavy jobs one machine runs at once, so a repository or per-project copy would size every clone's slots to one machine's cores.`,
    'Set it in ~/.infra-kit/infra-kit.json: run `ik config-set heavySlots <n> --global`.',
  ].join('\n')
}

type LayerRejectionMessageBuilder = (layer: LayerSource) => string

/**
 * Keys only the committed project layer may carry: each one must read the same on every clone.
 *
 * `mcp` feeds the committed `.mcp.json`, and the shallow layer merge would let a per-machine block
 * replace the project's wholesale and then be derived into the shared file. `vendorSource` decides
 * which repo is the sync source, `vendorTarget` what a target takes from it. `audit` is what CI
 * enforces at the root. `aliasRepo` names the dev host, which the helpers read from the project file
 * alone. `gitFlow` decides the branches every teammate's releases travel.
 */
const PROJECT_LAYER_ONLY_KEYS: Readonly<Record<string, LayerRejectionMessageBuilder>> = {
  aliasRepo: buildAliasRepoLayerRejectionMessage,
  configVersion: buildConfigVersionLayerRejectionMessage,
  gitFlow: buildGitFlowLayerRejectionMessage,
  mcp: buildMcpLayerRejectionMessage,
  vendorSource: buildVendorSourceLayerRejectionMessage,
  vendorTarget: buildVendorTargetLayerRejectionMessage,
  audit: buildAuditLayerRejectionMessage,
}

/** Keys only the user-global layer may carry: they describe this machine, not the project. */
const GLOBAL_LAYER_ONLY_KEYS: Readonly<Record<string, LayerRejectionMessageBuilder>> = {
  heavySlots: buildHeavySlotsLayerRejectionMessage,
}

// Nothing ran, so exit 2 and a payload an agent can act on: the file is newer than this CLI.
export const assertConfigVersionSupported = (layer1: Record<string, unknown>, filePath: string): void => {
  const { configVersion } = layer1

  if (typeof configVersion !== 'number' || configVersion <= SUPPORTED_CONFIG_VERSION) return

  throw new StructuredRefusalError(
    {
      status: 'refused',
      reason: 'config-version-unsupported',
      configVersion,
      supportedConfigVersion: SUPPORTED_CONFIG_VERSION,
      agentMode: agentMode.source,
    },
    2,
    {
      operation: 'load infra-kit.json',
      // `@latest` is not enough: pnpm serves a stale cached tag, so name the published version.
      remediation:
        'update the infra-kit CLI: `pnpm add -g infra-kit@<version>` with the version `pnpm view infra-kit version` prints, then re-run',
      stderrExcerpt: `${filePath} declares configVersion ${configVersion}; this CLI reads up to ${SUPPORTED_CONFIG_VERSION}`,
    },
  )
}

// Refused loudly rather than silently ignored: each key's message says why a per-machine copy is
// wrong and where the block belongs instead.
const assertNoProjectLayerOnlyKeys = (layer: LayerSource, parsedRaw: Record<string, unknown>): void => {
  for (const [key, buildMessage] of Object.entries(PROJECT_LAYER_ONLY_KEYS)) {
    if (key in parsedRaw) {
      throw new Error(buildMessage(layer))
    }
  }
}

const assertNoGlobalLayerOnlyKeys = (layer: LayerSource, parsedRaw: Record<string, unknown>): void => {
  for (const [key, buildMessage] of Object.entries(GLOBAL_LAYER_ONLY_KEYS)) {
    if (key in parsedRaw) {
      throw new Error(buildMessage(layer))
    }
  }
}

export const assertNoMisplacedKeys = (layer: LayerSource, parsedRaw: Record<string, unknown>): void => {
  if (!layer.required) assertNoProjectLayerOnlyKeys(layer, parsedRaw)
  if (!layer.isGlobal) assertNoGlobalLayerOnlyKeys(layer, parsedRaw)
}

/**
 * The REVOKE-first refusal for a service token found in an `infra-kit.json`. Ordered by urgency: the
 * credential is already exposed, so revoking it beats editing the file. Tokens live in a SIBLING
 * `tokens.json` (0600) that the config loader never reads — see `lib/env-tokens`.
 *
 * @example
 * buildEnvTokensRejectionMessage({ label: 'infra-kit.json', path: '/r/infra-kit.json', required: true })
 * // => 'Refusing to load infra-kit.json — `envTokens` is not a config key. …'
 */
export const buildEnvTokensRejectionMessage = (layer: LayerSource): string => {
  return [
    `Refusing to load ${layer.label} — \`envTokens\` is not a config key.`,
    'A service token in a config file can be committed, backed up by your editor, or shared.',
    '  1. REVOKE the token in Doppler now — treat it as compromised.',
    `  2. Remove the \`envTokens\` key from ${layer.path}.`,
    '  3. Re-add it privately: `infra-kit env-token-set <env>`',
    '     (it is written to ~/.infra-kit/projects/<repo>/tokens.json, mode 0600, never to the repo).',
  ].join('\n')
}
